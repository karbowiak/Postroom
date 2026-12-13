use std::{
    env,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::PathBuf,
    sync::{Arc, OnceLock},
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use rustls::{
    ClientConfig, RootCertStore,
    pki_types::{CertificateDer, pem::PemObject},
};
use tokio::net::{TcpStream, lookup_host};
use tokio_rustls::TlsConnector;
use url::{Host, Url};

fn normalized(host: &str) -> Result<String> {
    let host = host.trim().trim_end_matches('.');
    let address = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = address.parse::<IpAddr>() {
        return Ok(ip.to_string());
    }
    let parsed = Host::parse(host).context("invalid provider hostname")?;
    let name = parsed.to_string();
    ensure!(
        name.len() <= 253
            && name.split('.').all(|label| {
                !label.is_empty()
                    && label.len() <= 63
                    && !label.starts_with('-')
                    && !label.ends_with('-')
                    && label
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
            }),
        "invalid provider hostname"
    );
    Ok(name)
}

fn allow_private(host: &str) -> bool {
    env::var("POSTROOM_PRIVATE_SERVERS")
        .unwrap_or_default()
        .split(',')
        .filter_map(|value| normalized(value).ok())
        .any(|value| value == host)
}

fn public_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(matches!(a, 0 | 10 | 127 | 224..=255)
        || (a == 100 && (64..=127).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && (b == 168 || (b == 0 && matches!(c, 0 | 2)) || (b == 88 && c == 99)))
        || (a == 198 && (matches!(b, 18 | 19) || (b == 51 && c == 100)))
        || (a == 203 && b == 0 && c == 113))
}

pub(crate) fn public_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(ip) => public_ipv4(ip),
        IpAddr::V6(ip) => {
            if let Some(mapped) = ip.to_ipv4_mapped() {
                return public_ipv4(mapped);
            }
            let [a, b, ..] = ip.segments();
            a & 0xe000 == 0x2000
                && !(a == 0x2001 && (b <= 0x1ff || b == 0xdb8))
                && a != 0x2002
                && !(a == 0x3fff && b < 0x1000)
        }
    }
}

fn validate(host: &str, private: bool) -> Result<()> {
    if private {
        return Ok(());
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        ensure!(
            public_address(ip),
            "provider address is private or reserved"
        );
    } else {
        ensure!(
            host.contains('.')
                && ![".localhost", ".local", ".internal", ".lan", ".home"]
                    .iter()
                    .any(|suffix| host.ends_with(suffix)),
            "private provider hosts require POSTROOM_PRIVATE_SERVERS"
        );
    }
    Ok(())
}

pub fn check_host(host: &str) -> Result<()> {
    let host = normalized(host)?;
    validate(&host, allow_private(&host))
}

async fn addresses(host: &str, port: u16) -> Result<Vec<SocketAddr>> {
    let host = normalized(host)?;
    let private = allow_private(&host);
    check_host(&host)?;
    let addresses: Vec<_> =
        tokio::time::timeout(Duration::from_secs(8), lookup_host((&*host, port)))
            .await
            .context("provider DNS timed out")??
            .collect();
    ensure!(!addresses.is_empty(), "provider has no resolved addresses");
    ensure!(
        private || addresses.iter().all(|addr| public_address(addr.ip())),
        "provider resolved to a private or reserved address"
    );
    Ok(addresses)
}

pub async fn connect(host: &str, port: u16) -> Result<TcpStream> {
    let addresses = addresses(host, port).await?;
    Ok(
        tokio::time::timeout(Duration::from_secs(20), TcpStream::connect(&addresses[..]))
            .await
            .context("provider connection timed out")??,
    )
}

pub fn additional_provider_roots() -> Result<Vec<CertificateDer<'static>>> {
    let Some(path) = env::var_os("POSTROOM_PROVIDER_CA_FILE").map(PathBuf::from) else {
        return Ok(Vec::new());
    };
    let roots = CertificateDer::pem_file_iter(path)
        .context("open POSTROOM_PROVIDER_CA_FILE")?
        .collect::<Result<Vec<_>, _>>()
        .context("read POSTROOM_PROVIDER_CA_FILE")?;
    ensure!(
        !roots.is_empty(),
        "POSTROOM_PROVIDER_CA_FILE contains no certificates"
    );
    Ok(roots)
}

/// Every outbound TLS connection trusts the same roots: the public web roots plus any roots in
/// `POSTROOM_PROVIDER_CA_FILE`, with aws-lc-rs and TLS 1.2 or later.
fn tls_config() -> Result<ClientConfig> {
    let mut roots = RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    for certificate in additional_provider_roots()? {
        roots.add(certificate)?;
    }
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    Ok(ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth())
}

/// The connector for IMAP and SMTP providers, built once per process.
pub fn provider_tls() -> Result<&'static TlsConnector> {
    static CONNECTOR: OnceLock<TlsConnector> = OnceLock::new();
    if let Some(connector) = CONNECTOR.get() {
        return Ok(connector);
    }
    let config = tls_config()?;
    Ok(CONNECTOR.get_or_init(|| TlsConnector::from(Arc::new(config))))
}

/// An HTTP client builder on the shared roots rather than reqwest's platform verifier, so HTTP
/// providers are trusted exactly as IMAP and SMTP ones are.
pub fn http_builder() -> Result<reqwest::ClientBuilder> {
    let mut config = tls_config()?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(reqwest::Client::builder().tls_backend_preconfigured(config))
}

/// Build a client for the given provider URL. Callers must enforce the same
/// origin before sending credentials to any subsequently discovered target.
pub async fn http_client(url: &Url) -> Result<reqwest::Client> {
    let host = url.host_str().context("missing provider hostname")?;
    ensure!(
        url.username().is_empty() && url.password().is_none() && url.fragment().is_none(),
        "provider URL cannot contain credentials or fragments"
    );
    ensure!(
        url.scheme() == "https" || (url.scheme() == "http" && allow_private(&normalized(host)?)),
        "provider URL must use HTTPS"
    );
    let port = url
        .port_or_known_default()
        .context("missing provider port")?;
    let resolved = addresses(host, port).await?;
    Ok(http_builder()?
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(30))
        .resolve_to_addrs(host, &resolved)
        .build()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_addresses_exclude_local_and_transition_ranges() {
        for address in [
            "127.0.0.1",
            "100.64.0.1",
            "169.254.169.254",
            "::ffff:10.1.1.1",
            "fd00::1",
            "fe80::1",
            "2002:7f00:1::1",
            "2001:db8::1",
            "192.0.2.1",
        ] {
            assert!(!public_address(address.parse().unwrap()), "{address}");
        }
        for address in ["8.8.8.8", "2606:4700:4700::1111"] {
            assert!(public_address(address.parse().unwrap()), "{address}");
        }
        assert_eq!(normalized("EXAMPLE.COM.").unwrap(), "example.com");
        assert!(normalized("user@example.com").is_err());
        assert!(validate("example.internal", false).is_err());
        assert!(validate("127.0.0.1", true).is_ok());
    }
}
