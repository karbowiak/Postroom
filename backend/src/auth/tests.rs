use super::*;

#[test]
fn a_setup_code_matches_whatever_its_case_and_separators() {
    let code = SetupCode {
        normalized: normalize_setup_code("7kqm 2xwr-9tpd"),
        configured: false,
    };
    assert_eq!(code.display(), "7KQM-2XWR-9TPD");
    for input in ["7KQM-2XWR-9TPD", "7kqm2xwr9tpd", " 7KQM 2XWR 9TPD "] {
        assert!(code.matches(input), "{input}");
    }
    for input in ["", "---", "7KQM-2XWR-9TPE", "7KQM-2XWR"] {
        assert!(!code.matches(input), "{input}");
    }
}

fn ip(raw: &str) -> IpAddr {
    raw.parse().unwrap()
}

#[test]
fn trusted_proxy_networks_parse_and_match() {
    let pods = Network::parse("10.0.0.0/8").unwrap();
    assert!(pods.contains(ip("10.0.0.229")));
    assert!(pods.contains(ip("10.255.1.2")));
    assert!(!pods.contains(ip("11.0.0.1")));
    // An IPv4 address that arrives mapped into IPv6 is the same address.
    assert!(pods.contains(ip("::ffff:10.0.0.5")));
    assert!(!pods.contains(ip("fd00::1")));

    let one = Network::parse(" 192.0.2.7 ").unwrap();
    assert!(one.contains(ip("192.0.2.7")));
    assert!(!one.contains(ip("192.0.2.8")));

    let v6 = Network::parse("fd00::/8").unwrap();
    assert!(v6.contains(ip("fd12:3456::1")));
    assert!(!v6.contains(ip("fe80::1")));

    assert!(
        Network::parse("0.0.0.0/0")
            .unwrap()
            .contains(ip("203.0.113.9"))
    );
    assert!(Network::parse("::/0").unwrap().contains(ip("2001:db8::1")));

    for invalid in [
        "",
        "10.0.0.0/33",
        "fd00::/129",
        "example.test",
        "10.0.0/8",
        "10.0.0.0/x",
    ] {
        assert_eq!(Network::parse(invalid), None, "{invalid}");
    }
}

#[test]
fn the_forwarded_client_is_the_first_untrusted_hop_from_the_right() {
    let proxies = [
        Network::parse("10.0.0.0/8").unwrap(),
        Network::parse("198.51.100.0/24").unwrap(),
    ];
    let trusted = |address: IpAddr| proxies.iter().any(|network| network.contains(address));
    // The ingress appended the client it saw.
    assert_eq!(
        forwarded_client("203.0.113.5", trusted),
        Some(ip("203.0.113.5"))
    );
    // A CDN in front of it: skip the trusted hops, not the client's own claims to their left.
    assert_eq!(
        forwarded_client("192.0.2.66, 203.0.113.5, 198.51.100.4", trusted),
        Some(ip("203.0.113.5"))
    );
    // Only trusted hops: the nearest one to the client.
    assert_eq!(
        forwarded_client("10.0.0.3, 198.51.100.4", trusted),
        Some(ip("10.0.0.3"))
    );
    // Something that is not an address on the way is not guessed around.
    assert_eq!(forwarded_client("203.0.113.5, unknown", trusted), None);
}
