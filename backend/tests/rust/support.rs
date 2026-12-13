use std::{
    ffi::OsStr,
    fs::File,
    future::Future,
    path::{Path, PathBuf},
    process::{ExitStatus, Output, Stdio},
    time::Duration,
};

use futures_util::{SinkExt, StreamExt};
use reqwest::{Client, Method, RequestBuilder, Response, header};
use serde_json::{Value, json};
use sqlx::{
    SqlitePool,
    sqlite::{SqliteConnectOptions, SqlitePoolOptions},
};
use tempfile::TempDir;
use tokio::{
    net::TcpStream,
    process::{Child, Command},
    time::{sleep, timeout},
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream,
    tungstenite::{Message, client::IntoClientRequest},
};

// The fixtures seal credentials as the server does; the server's key handling goes unused here.
#[allow(dead_code)]
#[path = "../../src/secrets.rs"]
pub(crate) mod fixture_secrets;

pub const PASSWORD: &str = "synthetic initial passphrase";
/// The setup code every test server takes its first administrator with (`POSTROOM_SETUP_CODE`).
pub const SETUP_CODE: &str = "FIXTURE-SETUP-CODE";
const HTTP_TIMEOUT: Duration = Duration::from_secs(10);
const STARTUP_TIMEOUT: Duration = Duration::from_secs(15);

pub struct App {
    child: Option<Child>,
    _dir: TempDir,
    data: PathBuf,
    env: Vec<(String, String)>,
    base: String,
    client: Client,
}

#[derive(Debug)]
pub struct User {
    pub id: String,
    pub cookie: String,
}

pub struct Process {
    pub child: Child,
    log_path: PathBuf,
}

impl Process {
    pub fn spawn(mut command: Command, log_path: PathBuf) -> Self {
        let log = File::create(&log_path).expect("create test process log");
        let child = command
            .stdout(Stdio::from(log.try_clone().unwrap()))
            .stderr(Stdio::from(log))
            .spawn()
            .expect("spawn Postroom process");
        Self { child, log_path }
    }

    pub fn log(&self) -> String {
        String::from_utf8_lossy(&std::fs::read(&self.log_path).expect("read test process log"))
            .into_owned()
    }

    pub async fn wait(&mut self, limit: Duration) -> ExitStatus {
        timeout(limit, self.child.wait())
            .await
            .unwrap_or_else(|_| panic!("Postroom process did not exit\n{}", self.log()))
            .expect("wait for Postroom process")
    }

    pub async fn ready(&mut self, marker: &str) {
        timeout(STARTUP_TIMEOUT, async {
            loop {
                assert!(
                    self.child.try_wait().unwrap().is_none(),
                    "Postroom process exited\n{}",
                    self.log()
                );
                if self.log().contains(marker) {
                    return;
                }
                sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {marker}\n{}", self.log()));
    }

    #[cfg(unix)]
    pub async fn terminate(&mut self) {
        terminate(&mut self.child).await;
    }
}

#[cfg(unix)]
async fn terminate(child: &mut Child) {
    use rustix::process::{Pid, Signal, kill_process};

    let pid = Pid::from_raw(i32::try_from(child.id().expect("running Postroom process")).unwrap())
        .unwrap();
    kill_process(pid, Signal::TERM).expect("signal Postroom process");
    let status = timeout(STARTUP_TIMEOUT, child.wait())
        .await
        .expect("Postroom shutdown timed out")
        .unwrap();
    assert!(status.success(), "Postroom shutdown returned {status}");
}

impl App {
    pub fn new() -> Self {
        let app = Self::empty_destination();
        std::fs::create_dir(app.path()).expect("create disposable data directory");
        app
    }

    pub fn empty_destination() -> Self {
        let dir = tempfile::tempdir().expect("temporary Postroom data directory");
        Self {
            child: None,
            data: dir.path().join("data"),
            _dir: dir,
            env: vec![],
            base: String::new(),
            client: Client::builder()
                .no_proxy()
                .timeout(HTTP_TIMEOUT)
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("test HTTP client"),
        }
    }

    pub fn path(&self) -> &Path {
        &self.data
    }

    pub fn env(&mut self, key: &str, value: impl Into<String>) {
        self.env.retain(|(existing, _)| existing != key);
        self.env.push((key.into(), value.into()));
    }

    pub fn command(&self, args: impl IntoIterator<Item = impl AsRef<OsStr>>) -> Command {
        self.command_at(self.path(), args)
    }

    pub fn command_at(
        &self,
        data: &Path,
        args: impl IntoIterator<Item = impl AsRef<OsStr>>,
    ) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_postroom-server"));
        for (key, _) in std::env::vars_os() {
            if key.to_string_lossy().starts_with("POSTROOM_")
                || ["RUST_LOG", "CLICOLOR_FORCE"]
                    .iter()
                    .any(|name| key == *name)
            {
                command.env_remove(key);
            }
        }
        command
            .env("NO_COLOR", "1")
            .env("RUST_LOG", "warn")
            .env("TOKIO_WORKER_THREADS", "2")
            .env("POSTROOM_SETUP_CODE", SETUP_CODE)
            .envs(self.env.iter().map(|(key, value)| (key, value)))
            .arg("--data-dir")
            .arg(data)
            .args(args)
            .stdin(Stdio::null())
            .kill_on_drop(true);
        command
    }

    pub async fn run(&self, args: &[&str]) -> Output {
        timeout(Duration::from_secs(30), self.command(args).output())
            .await
            .expect("Postroom command timed out")
            .expect("run Postroom command")
    }

    pub async fn start(&mut self, mode: &str) {
        assert!(self.child.is_none());
        let log_path = self.path().join("test-server.log");
        let log = File::create(&log_path).expect("create test server log");
        let mut args = vec!["serve", "--bind", "127.0.0.1", "--port", "0"];
        if !mode.is_empty() {
            args.push(mode);
        }
        let child = self
            .command(args)
            .stdout(Stdio::from(log.try_clone().unwrap()))
            .stderr(Stdio::from(log))
            .spawn()
            .expect("spawn Postroom server");
        self.child = Some(child);
        self.base = timeout(STARTUP_TIMEOUT, async {
            loop {
                let output = std::fs::read_to_string(&log_path).unwrap_or_default();
                if let Some(address) = output
                    .split_inclusive('\n')
                    .filter(|line| line.ends_with('\n'))
                    .find_map(|line| {
                        let (_, address) = line.split_once("HTTP listening on http://")?;
                        address.trim().parse::<std::net::SocketAddr>().ok()
                    })
                {
                    assert!(
                        address.ip().is_loopback() && address.port() != 0,
                        "{address}"
                    );
                    break format!("http://{address}");
                }
                if let Some(status) = self.child.as_mut().unwrap().try_wait().unwrap() {
                    panic!("Postroom startup exited with {status}\n{output}");
                }
                sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap_or_else(|_| {
            panic!(
                "Postroom startup timed out\n{}",
                std::fs::read_to_string(log_path).unwrap_or_default()
            )
        });
        self.get("/health", None, 200).await;
    }

    pub async fn stop(&mut self) {
        if let Some(mut child) = self.child.take() {
            child.kill().await.expect("stop Postroom server");
        }
    }

    #[cfg(unix)]
    pub async fn shutdown(&mut self) {
        terminate(&mut self.child.take().expect("running Postroom server")).await;
    }

    pub fn base(&self) -> &str {
        assert!(!self.base.is_empty());
        &self.base
    }

    pub fn origin(&self) -> &str {
        self.env
            .iter()
            .find(|(key, _)| key == "POSTROOM_PUBLIC_URL")
            .map_or_else(|| self.base(), |(_, value)| value)
    }

    pub fn request(&self, method: Method, path: &str) -> RequestBuilder {
        self.client
            .request(method, format!("{}{path}", self.base()))
    }

    pub fn mutation(&self, method: Method, path: &str, user: Option<&User>) -> RequestBuilder {
        let request = self
            .request(method, path)
            .header(header::ORIGIN, self.origin());
        if let Some(user) = user {
            request.header(header::COOKIE, &user.cookie)
        } else {
            request
        }
    }

    pub async fn get(&self, path: &str, user: Option<&User>, expected: u16) -> Value {
        let mut request = self.request(Method::GET, path);
        if let Some(user) = user {
            request = request.header(header::COOKIE, &user.cookie);
        }
        let response = response(request, expected).await;
        if response
            .headers()
            .get(header::CONTENT_TYPE)
            .is_some_and(|media| media.as_bytes().starts_with(b"application/json"))
        {
            response.json().await.expect("JSON response")
        } else {
            Value::String(response.text().await.expect("text response"))
        }
    }

    pub async fn write(
        &self,
        method: Method,
        path: &str,
        user: Option<&User>,
        body: Value,
        expected: u16,
    ) -> Value {
        let response = response(self.mutation(method, path, user).json(&body), expected).await;
        if expected == 204 {
            assert!(response.bytes().await.unwrap().is_empty());
            Value::Null
        } else {
            response.json().await.expect("JSON response")
        }
    }

    pub async fn register(&self, name: &str) -> User {
        let email = format!("{name}@example.test");
        let registered = response(
            self.mutation(Method::POST, "/api/auth/register", None)
                .json(&json!({"email": email, "password": PASSWORD, "setupCode": SETUP_CODE})),
            200,
        )
        .await;
        assert_eq!(registered.headers()[header::CACHE_CONTROL], "no-store");
        let cookie = registered.headers()[header::SET_COOKIE].to_str().unwrap();
        for flag in ["HttpOnly", "SameSite=Lax", "Path=/", "Max-Age="] {
            assert!(cookie.contains(flag), "session cookie needs {flag}");
        }
        assert_eq!(
            cookie.contains("; Secure"),
            self.origin().starts_with("https:")
        );
        assert!(cookie.starts_with("imapmcp_session="));
        let cookie = cookie.split(';').next().unwrap().to_owned();
        let session: Value = response(
            self.request(Method::GET, "/api/auth/session")
                .header(header::COOKIE, &cookie),
            200,
        )
        .await
        .json()
        .await
        .unwrap();
        assert_eq!(session["user"]["email"], email);
        User {
            id: string(&session["user"]["accountId"]).to_owned(),
            cookie,
        }
    }

    pub async fn users(&self) -> (User, User) {
        let owner = self.register("owner").await;
        self.write(
            Method::PUT,
            "/api/admin/settings",
            Some(&owner),
            json!({"signup": "open"}),
            200,
        )
        .await;
        let tenant = self.register("tenant").await;
        assert_ne!(owner.id, tenant.id);
        (owner, tenant)
    }

    pub async fn db(&self, user: Option<&User>) -> SqlitePool {
        let path: PathBuf = match user {
            Some(user) => self
                .path()
                .join("users")
                .join(&user.id)
                .join("postroom.sqlite"),
            None => self.path().join("server.sqlite"),
        };
        SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(path)
                    .busy_timeout(Duration::from_secs(5)),
            )
            .await
            .expect("open disposable SQLite database")
    }

    pub async fn live(&self, user: &User) -> Live {
        let url = format!("{}/live", self.base().replacen("http:", "ws:", 1));
        let mut request = url.into_client_request().unwrap();
        request
            .headers_mut()
            .insert(header::ORIGIN, self.origin().parse().unwrap());
        request
            .headers_mut()
            .insert(header::COOKIE, user.cookie.parse().unwrap());
        let (socket, response) = timeout(HTTP_TIMEOUT, tokio_tungstenite::connect_async(request))
            .await
            .expect("WebSocket connection timed out")
            .expect("upgrade to WebSocket");
        assert_eq!(response.status(), 101);
        Live(socket)
    }
}

impl Drop for App {
    fn drop(&mut self) {
        if let Some(child) = &mut self.child {
            let _ = child.start_kill();
        }
    }
}

pub async fn response(request: RequestBuilder, expected: u16) -> Response {
    let response = request.send().await.expect("loopback HTTP request");
    if response.status().as_u16() != expected {
        let status = response.status();
        let path = response.url().path().to_owned();
        let body = response.text().await.unwrap_or_default();
        panic!("{path}: expected HTTP {expected}, got {status}: {body}");
    }
    response
}

pub fn string(value: &Value) -> &str {
    value
        .as_str()
        .unwrap_or_else(|| panic!("expected a JSON string, got {value}"))
}

pub async fn eventually<T, F: Future<Output = Option<T>>>(
    label: &str,
    limit: Duration,
    mut inspect: impl FnMut() -> F,
) -> T {
    timeout(limit, async {
        loop {
            if let Some(result) = inspect().await {
                return result;
            }
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {label}"))
}

pub struct Live(WebSocketStream<MaybeTlsStream<TcpStream>>);

impl Live {
    pub async fn frame(
        &mut self,
    ) -> Option<Result<Message, tokio_tungstenite::tungstenite::Error>> {
        timeout(HTTP_TIMEOUT, self.0.next())
            .await
            .expect("WebSocket read timed out")
    }

    pub async fn read(&mut self) -> Value {
        let frame = self
            .frame()
            .await
            .expect("WebSocket closed")
            .expect("WebSocket frame");
        let Message::Text(payload) = frame else {
            panic!("expected JSON text frame, got {frame:?}")
        };
        serde_json::from_str(&payload).expect("WebSocket JSON message")
    }

    pub async fn wait(&mut self, kind: &str) -> Value {
        for _ in 0..10 {
            let message = self.read().await;
            if message["type"] == kind {
                return message;
            }
        }
        panic!("missing WebSocket message {kind}");
    }

    pub async fn send(&mut self, body: Value) {
        self.send_text(body.to_string()).await;
    }

    pub async fn send_text(&mut self, body: String) {
        self.0
            .send(Message::Text(body.into()))
            .await
            .expect("send WebSocket message");
    }
}
