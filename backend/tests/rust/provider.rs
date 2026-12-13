use std::{future::Future, path::PathBuf, sync::Arc};

use axum::{
    Router,
    body::{Bytes, to_bytes},
    extract::Request,
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::any,
};
use rustls::{
    ServerConfig,
    pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject},
};
use tokio::{
    net::{TcpListener, TcpStream},
    task::{JoinHandle, JoinSet},
};
use tokio_rustls::{TlsAcceptor, server::TlsStream};

pub const HOST: &str = "127.0.0.1";

pub fn ca_file() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/imap-test-ca.pem")
}

pub fn tls_acceptor() -> TlsAcceptor {
    let cert =
        CertificateDer::from_pem_slice(include_bytes!("../fixtures/imap-test-server.pem")).unwrap();
    let key =
        PrivateKeyDer::from_pem_slice(include_bytes!("../fixtures/imap-test-key.pem")).unwrap();
    let config = ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(vec![cert], key)
    .unwrap();
    TlsAcceptor::from(Arc::new(config))
}

pub struct Peer {
    pub port: u16,
    task: JoinHandle<()>,
}

impl Peer {
    pub async fn http<F>(handle: impl Fn(HttpRequest) -> F + Send + Sync + 'static) -> Self
    where
        F: Future<Output = Response> + Send + 'static,
    {
        let listener = TcpListener::bind((HOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = Arc::new(handle);
        let router = Router::new().fallback(any(move |request: Request| {
            let handle = handle.clone();
            async move {
                let (parts, body) = request.into_parts();
                let bytes = to_bytes(body, 4 * 1024 * 1024).await;
                match bytes {
                    Ok(body) => {
                        handle(HttpRequest {
                            method: parts.method,
                            uri: parts.uri,
                            headers: parts.headers,
                            body,
                        })
                        .await
                    }
                    Err(_) => StatusCode::PAYLOAD_TOO_LARGE.into_response(),
                }
            }
        }));
        let task = tokio::spawn(async move {
            axum::serve(listener, router)
                .await
                .expect("run loopback fixture");
        });
        Self { port, task }
    }

    pub fn origin(&self) -> String {
        format!("http://{HOST}:{}", self.port)
    }

    pub async fn tcp<F>(handle: impl Fn(TcpStream) -> F + Send + Sync + 'static) -> Self
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let listener = TcpListener::bind((HOST, 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            let mut peers = JoinSet::new();
            loop {
                tokio::select! {
                    next = listener.accept() => {
                        let (stream, _) = next.expect("accept synthetic peer");
                        peers.spawn(handle(stream));
                    }
                    Some(done) = peers.join_next() => {
                        done.expect("synthetic peer failed");
                    }
                }
            }
        });
        Self { port, task }
    }

    pub async fn tls<F>(handle: impl Fn(TlsStream<TcpStream>) -> F + Send + Sync + 'static) -> Self
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let acceptor = tls_acceptor();
        let handle = Arc::new(handle);
        Self::tcp(move |stream| {
            let acceptor = acceptor.clone();
            let handle = handle.clone();
            async move {
                if let Ok(stream) = acceptor.accept(stream).await {
                    handle(stream).await;
                }
            }
        })
        .await
    }

    pub fn assert_running(&self) {
        assert!(!self.task.is_finished(), "synthetic peer exited");
    }
}

pub struct HttpRequest {
    pub method: Method,
    pub uri: Uri,
    pub headers: HeaderMap,
    pub body: Bytes,
}

impl Drop for Peer {
    fn drop(&mut self) {
        self.task.abort();
    }
}
