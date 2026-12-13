//! The packaged web app (`nsh package --target web`) at the origin's root, served as Native Shell's
//! hosting rules ask: `index.html` and `manifest.webmanifest` revalidated on every load, every other
//! file (each named by its content) cached for a year, precompressed copies for the browsers that
//! accept them, and a browser's navigation to one of the app's own paths answered with the app's
//! page. The API's routes come first, and an unknown path under one of the API's own prefixes stays
//! a 404.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use anyhow::ensure;
use axum::{
    Extension, Router,
    body::Body,
    extract::Request,
    http::{HeaderValue, Method, StatusCode, Uri, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
};
use tower_http::services::ServeDir;

#[cfg(test)]
mod tests;

/// Prefixes the API owns: an unknown path under one is the API's 404, never the app's page.
const API_PATHS: &[&str] = &[
    "/api",
    "/mcp",
    "/oauth",
    "/.well-known",
    "/live",
    "/docs",
    "/openapi.json",
    "/health",
];

/// Files revalidated on every load, so a new release shows at once.
const REVALIDATED: &[&str] = &["/index.html", "/manifest.webmanifest"];

/// The service worker that shows Web Push notices. It lives at the root, so its scope is the
/// whole app, and the server serves it: the web package has no place for it.
const PUSH_WORKER: &str = "/push-worker.js";

pub struct WebApp {
    dir: PathBuf,
    files: ServeDir,
}

impl WebApp {
    /// The web app in `dir`, the output directory of `nsh package --target web`: the site itself,
    /// or the one folder in it that holds the site, as nsh writes it (`<dir>/<app name>/`).
    pub fn open(dir: &Path) -> anyhow::Result<Self> {
        let dir = site(dir)?;
        let files = ServeDir::new(&dir)
            .precompressed_br()
            .precompressed_gzip()
            .append_index_html_on_directories(false);
        Ok(Self { dir, files })
    }

    /// The directory the site is served from.
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Serves the app behind `router`'s routes. A browser's `GET /` loads the app's page; any other
    /// request there (an MCP client's) still reaches the API's root.
    pub fn mount(self, router: Router) -> Router {
        router
            .fallback(fallback)
            .layer(middleware::from_fn(root))
            .layer(Extension(Arc::new(self)))
    }

    async fn serve(&self, request: Request) -> Response {
        let path = request.uri().path();
        if !matches!(*request.method(), Method::GET | Method::HEAD) || owned_by_api(path) {
            return StatusCode::NOT_FOUND.into_response();
        }
        if path == PUSH_WORKER {
            return push_worker();
        }
        let (mut parts, body) = request.into_parts();
        // One of the app's own paths (`/mail/inbox`): the app's page, which shows the place it names.
        if navigation(&parts.headers, parts.uri.path()) {
            parts.uri = Uri::from_static("/index.html");
        }
        let file = parts.uri.path().to_owned();
        let response = match self
            .files
            .clone()
            .try_call(Request::from_parts(parts, body))
            .await
        {
            Ok(response) => response.map(Body::new),
            Err(error) => {
                let failure = crate::logging::Failure::of_error(&error);
                tracing::warn!(%failure, "read a web app file");
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        };
        with_headers(response, &file)
    }
}

/// The site in `dir`: `dir` when it holds `index.html`, else its one folder that does.
fn site(dir: &Path) -> anyhow::Result<PathBuf> {
    if dir.join("index.html").is_file() {
        return Ok(dir.to_path_buf());
    }
    let sites: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| path.join("index.html").is_file())
                .collect()
        })
        .unwrap_or_default();
    ensure!(
        sites.len() == 1,
        "{} has no index.html: give the output directory of `nsh package --target web`",
        dir.display()
    );
    Ok(sites.into_iter().next().unwrap_or_default())
}

/// Answers a browser's `GET /` with the app's page, and passes every other request on.
async fn root(Extension(web): Extension<Arc<WebApp>>, request: Request, next: Next) -> Response {
    if request.uri().path() == "/"
        && request.method() == Method::GET
        && navigation(request.headers(), "/")
    {
        return web.serve(request).await;
    }
    next.run(request).await
}

async fn fallback(Extension(web): Extension<Arc<WebApp>>, request: Request) -> Response {
    web.serve(request).await
}

/// The service worker, revalidated on every load so a new release replaces the installed one.
fn push_worker() -> Response {
    (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/javascript; charset=utf-8"),
            ),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-cache")),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
        ],
        include_str!("web_app/push-worker.js"),
    )
        .into_response()
}

fn owned_by_api(path: &str) -> bool {
    API_PATHS.iter().any(|prefix| {
        path.strip_prefix(prefix)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    })
}

/// A browser loading a page: a path whose last segment has no file extension, and an `Accept`
/// that asks for HTML. Files keep their own URLs, and the app's own requests get the server's answer.
fn navigation(headers: &axum::http::HeaderMap, path: &str) -> bool {
    let last = path.rsplit('/').next().unwrap_or_default();
    !last.contains('.')
        && headers
            .get_all(header::ACCEPT)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .any(|value| value.contains("text/html"))
}

fn with_headers(mut response: Response, file: &str) -> Response {
    let headers = response.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    let status = response.status();
    if !(status.is_success() || status == StatusCode::NOT_MODIFIED) {
        return response;
    }
    let headers = response.headers_mut();
    if REVALIDATED.contains(&file) {
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    } else {
        headers.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=31536000, immutable"),
        );
    }
    if file == "/index.html" {
        // The page's own policy is a meta tag, which cannot say who may frame it.
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("frame-ancestors 'none'"),
        );
    }
    response
}
