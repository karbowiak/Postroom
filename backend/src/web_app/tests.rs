use super::*;

use anyhow::Result;
use axum::routing::get;

/// A web build as `nsh package --target web` lays it out, beside a stand-in for the API.
async fn serve() -> Result<(tempfile::TempDir, String, tokio::task::JoinHandle<()>)> {
    let dir = tempfile::tempdir()?;
    std::fs::write(
        dir.path().join("index.html"),
        "<!doctype html><title>Postroom</title>",
    )?;
    std::fs::write(dir.path().join("app-3f9c2a1b.js"), "console.log('app')")?;
    std::fs::write(dir.path().join("app-3f9c2a1b.js.br"), "brotli bytes")?;
    std::fs::write(dir.path().join("runtime-77aa01.wasm"), b"\0asm")?;
    std::fs::write(dir.path().join("manifest.webmanifest"), "{}")?;
    let api = Router::new()
        .route("/", get(|| async { "api root" }).post(|| async { "mcp" }))
        .route("/api/ping", get(|| async { "pong" }));
    let app = WebApp::open(dir.path())?.mount(api);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.ok();
    });
    Ok((dir, format!("http://{address}"), server))
}

const PAGE: &str = "text/html,application/xhtml+xml";

#[tokio::test]
async fn a_browser_gets_the_page_at_the_root_and_at_the_apps_own_paths() -> Result<()> {
    let (_dir, base, server) = serve().await?;
    let client = reqwest::Client::builder().no_proxy().build()?;
    for path in ["/", "/mail/inbox", "/contacts/107"] {
        let response = client
            .get(format!("{base}{path}"))
            .header(header::ACCEPT, PAGE)
            .send()
            .await?;
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "no-cache",
            "{path}"
        );
        assert_eq!(
            response.headers()[header::CONTENT_SECURITY_POLICY],
            "frame-ancestors 'none'"
        );
        assert!(
            response.text().await?.contains("<title>Postroom</title>"),
            "{path}"
        );
    }
    server.abort();
    Ok(())
}

#[tokio::test]
async fn the_api_answers_first_and_keeps_its_own_unknown_paths() -> Result<()> {
    let (_dir, base, server) = serve().await?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    // Not a browser page load: the API's own root, for MCP clients and the API reference.
    assert_eq!(
        client.get(format!("{base}/")).send().await?.text().await?,
        "api root"
    );
    assert_eq!(
        client.post(format!("{base}/")).send().await?.text().await?,
        "mcp"
    );
    assert_eq!(
        client
            .get(format!("{base}/api/ping"))
            .header(header::ACCEPT, PAGE)
            .send()
            .await?
            .text()
            .await?,
        "pong"
    );
    for path in [
        "/api/nothing",
        "/mcp/nothing",
        "/live/x",
        "/.well-known/nothing",
    ] {
        let response = client
            .get(format!("{base}{path}"))
            .header(header::ACCEPT, PAGE)
            .send()
            .await?;
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
    }
    // A request that is not a page load gets no page, and only GET and HEAD read files.
    assert_eq!(
        client
            .get(format!("{base}/mail/inbox"))
            .header(header::ACCEPT, "application/json")
            .send()
            .await?
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .post(format!("{base}/mail/inbox"))
            .header(header::ACCEPT, PAGE)
            .send()
            .await?
            .status(),
        StatusCode::NOT_FOUND
    );
    server.abort();
    Ok(())
}

#[tokio::test]
async fn files_keep_their_urls_and_cache_as_nsh_hosting_asks() -> Result<()> {
    let (_dir, base, server) = serve().await?;
    let client = reqwest::Client::builder().no_proxy().build()?;
    let script = client.get(format!("{base}/app-3f9c2a1b.js")).send().await?;
    assert_eq!(script.status(), StatusCode::OK);
    assert_eq!(
        script.headers()[header::CACHE_CONTROL],
        "public, max-age=31536000, immutable"
    );
    assert_eq!(script.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert_eq!(script.text().await?, "console.log('app')");
    // The precompressed copy, to a browser that takes Brotli.
    let compressed = client
        .get(format!("{base}/app-3f9c2a1b.js"))
        .header(header::ACCEPT_ENCODING, "br")
        .send()
        .await?;
    assert_eq!(compressed.headers()[header::CONTENT_ENCODING], "br");
    let wasm = client
        .get(format!("{base}/runtime-77aa01.wasm"))
        .send()
        .await?;
    assert_eq!(wasm.headers()[header::CONTENT_TYPE], "application/wasm");
    let manifest = client
        .get(format!("{base}/manifest.webmanifest"))
        .send()
        .await?;
    assert_eq!(manifest.headers()[header::CACHE_CONTROL], "no-cache");
    let missing = client
        .get(format!("{base}/missing-0a1b2c.js"))
        .header(header::ACCEPT, PAGE)
        .send()
        .await?;
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    assert!(missing.headers().get(header::CACHE_CONTROL).is_none());
    server.abort();
    Ok(())
}

#[tokio::test]
async fn the_push_worker_is_served_at_the_root_and_revalidated() -> Result<()> {
    let (_dir, base, server) = serve().await?;
    let client = reqwest::Client::builder().no_proxy().build()?;
    let worker = client.get(format!("{base}/push-worker.js")).send().await?;
    assert_eq!(worker.status(), StatusCode::OK);
    assert_eq!(
        worker.headers()[header::CONTENT_TYPE],
        "text/javascript; charset=utf-8"
    );
    assert_eq!(worker.headers()[header::CACHE_CONTROL], "no-cache");
    assert!(
        worker
            .text()
            .await?
            .contains("addEventListener('notificationclick'")
    );
    let posted = client.post(format!("{base}/push-worker.js")).send().await?;
    assert_eq!(posted.status(), StatusCode::NOT_FOUND);
    server.abort();
    Ok(())
}

#[test]
fn a_directory_without_a_page_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let error = WebApp::open(dir.path()).err().unwrap().to_string();
    assert!(error.contains("has no index.html"), "{error}");
}

#[test]
fn nsh_output_with_the_site_in_a_folder_named_after_the_app_is_served_from_that_folder() {
    // `nsh package --target web -o <dir>` writes the site to <dir>/<app name>/.
    let dir = tempfile::tempdir().unwrap();
    let site = dir.path().join("Postroom");
    std::fs::create_dir(&site).unwrap();
    std::fs::write(site.join("index.html"), "<!doctype html>").unwrap();
    assert_eq!(WebApp::open(dir.path()).unwrap().dir(), site);
    // Two sites leave the choice to the operator.
    let other = dir.path().join("Other");
    std::fs::create_dir(&other).unwrap();
    std::fs::write(other.join("index.html"), "<!doctype html>").unwrap();
    let error = WebApp::open(dir.path()).err().unwrap().to_string();
    assert!(error.contains("has no index.html"), "{error}");
}
