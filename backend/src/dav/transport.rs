use std::{collections::HashSet, time::Duration};

use anyhow::{Context, Result, bail, ensure};
use quick_xml::{
    NsReader, XmlVersion, escape::resolve_predefined_entity, events::Event, name::ResolveResult,
};
use reqwest::{
    Method, Response, StatusCode,
    header::{ACCEPT, ACCEPT_ENCODING, CONTENT_TYPE, ETAG, IF_MATCH, IF_NONE_MATCH, LOCATION},
};
use url::Url;

use super::Kind;
use crate::{
    logging::{Fixed, ProviderStatus},
    outbound,
};

const DAV: &str = "DAV:";
const ICAL: &str = "http://apple.com/ns/ical/";
const MAX_XML: usize = 4 * 1024 * 1024;
pub(super) const MAX_OBJECT: usize = 1024 * 1024;
const MAX_ROWS: usize = 5_000;
const DISCOVERY_PROPERTIES: &str = r#"<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="urn:ietf:params:xml:ns:carddav" xmlns:i="http://apple.com/ns/ical/"><d:prop><d:resourcetype/><d:displayname/><d:sync-token/><d:current-user-principal/><c:calendar-home-set/><a:addressbook-home-set/><d:current-user-privilege-set/><i:calendar-color/></d:prop></d:propfind>"#;
const CALENDAR_REPORT: &str = r#"<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"/></c:filter></c:calendar-query>"#;
const CONTACT_REPORT: &str = r#"<a:addressbook-query xmlns:d="DAV:" xmlns:a="urn:ietf:params:xml:ns:carddav"><d:prop><d:getetag/></d:prop><a:filter/></a:addressbook-query>"#;

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(super) struct Credentials {
    pub username: String,
    pub password: String,
}

pub(super) struct Dav {
    base: Url,
    kind: Kind,
    credentials: Credentials,
}

pub(super) struct Collection {
    pub url: Url,
    pub name: String,
    pub color: Option<String>,
    pub writable: bool,
    pub sync_token: Option<String>,
}

pub(super) enum DiscoveryRoot {
    Collection(Collection),
    Homes(Vec<Url>),
}

pub(super) struct RemoteObject {
    pub url: Url,
    pub etag: Option<String>,
}

#[derive(Debug)]
pub(crate) struct ObjectHttpStatus(pub StatusCode);

impl std::fmt::Display for ObjectHttpStatus {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(out, "DAV object request returned HTTP {}", self.0.as_u16())
    }
}

impl std::error::Error for ObjectHttpStatus {}

pub(super) fn service_url(raw: &str) -> Result<Url> {
    ensure!(
        raw.len() <= 2048
            && !raw
                .chars()
                .any(|character| character == '\\' || character.is_control()),
        "DAV URL exceeds the length limit or contains invalid characters"
    );
    let url = Url::parse(raw).context("invalid DAV URL")?;
    check_url(&url)?;
    Ok(url)
}

fn check_url(url: &Url) -> Result<()> {
    ensure!(
        matches!(url.scheme(), "https" | "http")
            && url.host().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "DAV URLs require an HTTP origin and a path without credentials, query, or fragment"
    );
    let path = url.path().to_ascii_lowercase();
    ensure!(
        !["%2f", "%5c", "%00", "%25"]
            .iter()
            .any(|escape| path.contains(escape)),
        "DAV URL contains an ambiguous path escape"
    );
    Ok(())
}

impl Dav {
    pub(super) fn new(base: Url, kind: Kind, credentials: Credentials) -> Self {
        Self {
            base,
            kind,
            credentials,
        }
    }

    fn target(&self, parent: &Url, href: &str) -> Result<Url> {
        ensure!(
            !href.is_empty()
                && href.len() <= 2048
                && !href.contains(['\\', '\0', '\n', '\r', '\t']),
            "invalid DAV href"
        );
        let url = parent.join(href).context("invalid DAV href")?;
        check_url(&url)?;
        ensure!(
            url.origin() == self.base.origin(),
            "DAV href left the configured origin"
        );
        Ok(url)
    }

    async fn request(
        &self,
        target: &Url,
        method: Method,
        xml: Option<(&'static str, &'static str)>,
        etag: Option<&str>,
    ) -> Result<Response> {
        let mut request = self.request_builder(target, method).await?;
        if let Some((depth, body)) = xml {
            request = request
                .header("Depth", depth)
                .header(CONTENT_TYPE, "application/xml; charset=utf-8")
                .body(body);
        }
        if let Some(tag) = etag {
            request = request.header(IF_MATCH, tag);
        }
        send(request).await
    }

    async fn request_builder(
        &self,
        target: &Url,
        method: Method,
    ) -> Result<reqwest::RequestBuilder> {
        check_url(target)?;
        ensure!(
            target.origin() == self.base.origin(),
            "DAV URL left the configured origin"
        );
        let client = outbound::http_client(target)
            .await
            .map_err(|_| anyhow::anyhow!("DAV destination failed outbound policy"))?;
        Ok(client
            .request(method, target.clone())
            // Some Nextcloud proxies weaken object ETags when content encoding is negotiable.
            .header(ACCEPT_ENCODING, "identity")
            .timeout(Duration::from_secs(8))
            .basic_auth(&self.credentials.username, Some(&self.credentials.password)))
    }

    pub(super) fn object_url(&self, collection: &Url, href: &str) -> Result<Url> {
        ensure!(
            collection.origin() == self.base.origin(),
            "DAV collection left the configured origin"
        );
        let url = self.target(&directory_url(collection), href)?;
        ensure!(
            direct_child(collection, &url) && !url.path().ends_with('/'),
            "DAV object is outside its collection"
        );
        Ok(url)
    }

    pub(super) fn collection_child_url(&self, home: &Url, name: &str) -> Result<Url> {
        let url = self.target(&directory_url(home), &format!("{name}/"))?;
        ensure!(
            direct_child(home, &url),
            "DAV collection is outside its home"
        );
        Ok(url)
    }

    pub(super) async fn write_collection(
        &self,
        url: &Url,
        create: bool,
        body: String,
    ) -> Result<Response> {
        let method: &[u8] = match (self.kind, create) {
            (Kind::Caldav, true) => b"MKCALENDAR",
            (Kind::Carddav, true) => b"MKCOL",
            (_, false) => b"PROPPATCH",
        };
        let mut request = self
            .request_builder(url, Method::from_bytes(method)?)
            .await?
            .header(CONTENT_TYPE, "application/xml; charset=utf-8");
        if create {
            request = request.header(IF_NONE_MATCH, "*");
        }
        send(request.body(body)).await
    }

    pub(super) async fn post_collection_access(
        &self,
        url: &Url,
        body: String,
        reviewed: Option<&str>,
    ) -> Result<Response> {
        let mut request = self
            .request_builder(url, Method::POST)
            .await?
            .header(CONTENT_TYPE, "application/xml; charset=utf-8");
        if let Some(tag) = reviewed {
            request = request.header(IF_MATCH, strong_etag(tag).context("invalid reviewed ETag")?);
        }
        send(request.body(body)).await
    }

    pub(super) async fn put(
        &self,
        url: &Url,
        raw: &str,
        reviewed: Option<&str>,
    ) -> Result<Response> {
        self.put_with_lock(url, raw, reviewed, None).await
    }

    pub(super) async fn put_with_lock(
        &self,
        url: &Url,
        raw: &str,
        reviewed: Option<&str>,
        lock: Option<&str>,
    ) -> Result<Response> {
        ensure!(raw.len() <= MAX_OBJECT, "DAV object exceeds its size limit");
        let content_type = match self.kind {
            Kind::Caldav => "text/calendar; charset=utf-8",
            Kind::Carddav => "text/vcard; charset=utf-8",
        };
        let request = self
            .request_builder(url, Method::PUT)
            .await?
            .header(CONTENT_TYPE, content_type);
        let mut request = match reviewed {
            Some(etag) => request.header(
                IF_MATCH,
                strong_etag(etag).context("invalid reviewed ETag")?,
            ),
            None => request.header(IF_NONE_MATCH, "*"),
        };
        if let Some(lock) = lock {
            request = request.header("If", format!("(<{lock}>)"));
        }
        send(request.body(raw.to_owned())).await
    }

    pub(super) async fn delete(&self, url: &Url, reviewed: &str) -> Result<Response> {
        let reviewed = strong_etag(reviewed).context("invalid reviewed ETag")?;
        self.request(url, Method::DELETE, None, Some(reviewed))
            .await
    }

    pub(super) async fn head(&self, url: &Url) -> Result<Response> {
        self.request(url, Method::HEAD, None, None).await
    }

    pub(super) async fn options(&self, url: &Url) -> Result<Response> {
        self.request(url, Method::OPTIONS, None, None).await
    }

    pub(super) async fn lock_object(
        &self,
        url: &Url,
        reviewed: &str,
        body: String,
        timeout: u32,
    ) -> Result<Response> {
        let tag = strong_etag(reviewed).context("invalid reviewed ETag")?;
        let request = self
            .request_builder(url, Method::from_bytes(b"LOCK")?)
            .await?
            .header(IF_MATCH, tag)
            .header(CONTENT_TYPE, "application/xml; charset=utf-8")
            .header("Depth", "0")
            .header("Timeout", format!("Second-{timeout}"))
            .body(body);
        send(request).await
    }

    pub(super) async fn unlock_object(&self, url: &Url, token: &str) -> Result<Response> {
        let request = self
            .request_builder(url, Method::from_bytes(b"UNLOCK")?)
            .await?
            .header("Lock-Token", format!("<{token}>"));
        send(request).await
    }

    pub(super) async fn delete_collection(
        &self,
        url: &Url,
        reviewed: Option<&str>,
    ) -> Result<Response> {
        let reviewed = reviewed
            .map(|tag| strong_etag(tag).context("invalid reviewed ETag"))
            .transpose()?;
        self.request(url, Method::DELETE, None, reviewed).await
    }

    pub(super) async fn read_children(
        &self,
        url: &Url,
        body: &'static str,
    ) -> Result<Vec<(Url, Node)>> {
        let response = self
            .request(
                url,
                Method::from_bytes(b"PROPFIND")?,
                Some(("1", body)),
                None,
            )
            .await?;
        ensure!(
            response.status() == StatusCode::MULTI_STATUS,
            "DAV did not return collection members"
        );
        let bytes = read_body(response, MAX_XML).await?;
        let mut seen = HashSet::new();
        let mut has_self = false;
        let mut rows = Vec::new();
        for row in multistatus_responses(&bytes, false)? {
            let href = row.required(DAV, "href")?.value()?;
            let found = self.target(&directory_url(url), href)?;
            let is_self = same_resource(url, &found);
            ensure!(
                is_self || direct_child(url, &found),
                "DAV reported a member outside its collection"
            );
            ensure!(
                seen.insert(found.path().trim_end_matches('/').to_owned()),
                "DAV repeated a collection member"
            );
            has_self |= is_self;
            rows.push((found, row));
        }
        ensure!(has_self, "DAV omitted the queried collection");
        Ok(rows)
    }

    pub(super) async fn conditional_move(
        &self,
        source: &Url,
        destination: &Url,
        reviewed: &str,
    ) -> Result<Response> {
        check_url(destination)?;
        ensure!(
            destination.origin() == self.base.origin(),
            "DAV MOVE left the configured origin"
        );
        let tag = strong_etag(reviewed).context("invalid reviewed ETag")?;
        let request = self
            .request_builder(source, Method::from_bytes(b"MOVE")?)
            .await?
            .header(IF_MATCH, tag)
            .header("Destination", destination.as_str())
            .header("Overwrite", "F");
        send(request).await
    }

    pub(super) async fn report(&self, url: &Url, body: &'static str) -> Result<Response> {
        self.request(url, Method::from_bytes(b"REPORT")?, Some(("1", body)), None)
            .await
    }

    async fn properties(&self, mut url: Url, depth: &'static str) -> Result<(Url, Response)> {
        for _ in 0..4 {
            let response = self
                .request(
                    &url,
                    Method::from_bytes(b"PROPFIND")?,
                    Some((depth, DISCOVERY_PROPERTIES)),
                    None,
                )
                .await?;
            match response.status().as_u16() {
                301 | 302 | 307 | 308 => {
                    let location = response
                        .headers()
                        .get(LOCATION)
                        .and_then(|value| value.to_str().ok())
                        .context("DAV redirect is missing a valid location")?;
                    url = self.target(&url, location)?;
                }
                _ => return Ok((url, response)),
            }
        }
        bail!("too many DAV discovery redirects")
    }

    fn self_row(&self, url: &Url, rows: Vec<Row>) -> Result<Row> {
        ensure!(
            rows.len() == 1,
            "DAV depth-zero discovery returned an unexpected number of resources"
        );
        let row = rows
            .into_iter()
            .next()
            .context("missing DAV discovery resource")?;
        let target = self.target(&directory_url(url), &row.href)?;
        ensure!(
            same_resource(&target, url),
            "DAV discovery returned an unrelated resource"
        );
        Ok(row)
    }

    pub(super) async fn discover_root(&self) -> Result<DiscoveryRoot> {
        let (mut url, response) = self.properties(self.base.clone(), "0").await?;
        let mut row =
            if matches!(response.status().as_u16(), 404 | 405 | 501) && self.base.path() == "/" {
                None
            } else {
                Some(self.self_row(&url, multistatus(response).await?)?)
            };
        if self.base.path() == "/" && row.as_ref().is_none_or(|row| !self.has_discovery(row)) {
            let well_known = self.target(&self.base, self.kind.well_known())?;
            let (resolved, response) = self.properties(well_known, "0").await?;
            url = resolved;
            row = Some(self.self_row(&url, multistatus(response).await?)?);
        }
        let row = row.context("DAV service did not advertise discovery properties")?;
        if self.is_collection(&row)? {
            return Ok(DiscoveryRoot::Collection(self.collection(url, &row)));
        }
        let (namespace, property) = self.kind.home_property();
        let homes = if let Some(home) = row.property(namespace, property) {
            self.homes(&url, home)?
        } else {
            let principal = row
                .property(DAV, "current-user-principal")
                .context("DAV service did not advertise its principal")?
                .required(DAV, "href")?;
            let principal = self.target(&directory_url(&url), principal.value()?)?;
            let (principal, response) = self.properties(principal, "0").await?;
            let row = self.self_row(&principal, multistatus(response).await?)?;
            let home = row
                .property(namespace, property)
                .context("DAV principal did not advertise its home")?;
            self.homes(&principal, home)?
        };
        Ok(DiscoveryRoot::Homes(homes))
    }

    pub(super) async fn discover(&self) -> Result<Vec<Collection>> {
        let homes = match self.discover_root().await? {
            DiscoveryRoot::Collection(collection) => return Ok(vec![collection]),
            DiscoveryRoot::Homes(homes) => homes,
        };
        let mut collections = Vec::new();
        let mut seen = HashSet::new();
        for home in homes {
            for collection in self.discover_home(home).await? {
                ensure!(
                    seen.insert(collection.url.clone()),
                    "duplicate DAV collection"
                );
                collections.push(collection);
            }
        }
        Ok(collections)
    }

    pub(super) async fn probe_capabilities(
        &self,
        url: &Url,
        body: &'static str,
    ) -> Result<(Response, Response)> {
        tokio::try_join!(
            self.request(url, Method::OPTIONS, None, None),
            self.read_properties(url, body),
        )
    }

    pub(super) async fn read_properties(&self, url: &Url, body: &'static str) -> Result<Response> {
        self.request(
            url,
            Method::from_bytes(b"PROPFIND")?,
            Some(("0", body)),
            None,
        )
        .await
    }

    pub(super) async fn capability_row(&self, url: &Url, response: Response) -> Result<Node> {
        let body = read_body(response, MAX_XML).await?;
        let [row]: [Node; 1] = multistatus_responses(&body, true)?
            .try_into()
            .map_err(|_| anyhow::anyhow!("expected one DAV capability resource"))?;
        let href = row.required(DAV, "href")?.value()?;
        let resource = self.target(&directory_url(url), href)?;
        ensure!(
            same_resource(&resource, url),
            "DAV capabilities returned an unrelated resource"
        );
        Ok(row)
    }

    pub(super) async fn collection_creation_status(
        &self,
        response: Response,
    ) -> Result<Option<Node>> {
        let body = read_body(response, 64 * 1024).await?;
        if body.iter().all(u8::is_ascii_whitespace) {
            return Ok(None);
        }
        let root = read_xml_document(&body, false)?;
        let expected = match self.kind {
            Kind::Caldav => root.is("urn:ietf:params:xml:ns:caldav", "mkcalendar-response"),
            Kind::Carddav => root.is(DAV, "mkcol-response"),
        };
        ensure!(expected, "unexpected DAV collection creation response");
        Ok(Some(root))
    }

    fn has_discovery(&self, row: &Row) -> bool {
        let (namespace, name) = self.kind.home_property();
        row.property(namespace, name).is_some()
            || row.property(DAV, "current-user-principal").is_some()
            || self.is_collection(row).unwrap_or(false)
    }

    fn homes(&self, base: &Url, node: &Node) -> Result<Vec<Url>> {
        ensure!(
            !node.children.is_empty() && node.children.len() <= 8,
            "invalid DAV home list"
        );
        let mut homes = Vec::new();
        for href in &node.children {
            ensure!(href.is(DAV, "href"), "invalid DAV home entry");
            let url = self.target(&directory_url(base), href.value()?)?;
            ensure!(
                !homes.iter().any(|old| same_resource(old, &url)),
                "duplicate DAV home"
            );
            homes.push(url);
        }
        Ok(homes)
    }

    async fn discover_home(&self, home: Url) -> Result<Vec<Collection>> {
        let (url, response) = self.properties(home, "1").await?;
        let mut collections = Vec::new();
        let mut seen = HashSet::new();
        let mut has_home = false;
        for row in multistatus(response).await? {
            let target = self.target(&directory_url(&url), &row.href)?;
            ensure!(
                seen.insert(target.path().trim_end_matches('/').to_owned()),
                "duplicate DAV resource"
            );
            let resource_type = row
                .property(DAV, "resourcetype")
                .context("DAV discovery omitted a resource type")?;
            if same_resource(&target, &url) {
                ensure!(
                    resource_type.child(DAV, "collection").is_some(),
                    "DAV home is not a collection"
                );
                has_home = true;
                if self.is_collection(&row)? {
                    collections.push(self.collection(target, &row));
                }
            } else {
                ensure!(
                    direct_child(&url, &target),
                    "DAV discovery returned a resource outside its home"
                );
                if self.is_collection(&row)? {
                    collections.push(self.collection(target, &row));
                }
            }
        }
        ensure!(has_home, "DAV discovery omitted the home collection");
        Ok(collections)
    }

    fn is_collection(&self, row: &Row) -> Result<bool> {
        let Some(resource_type) = row.property(DAV, "resourcetype") else {
            return Ok(false);
        };
        let (ns, name) = self.kind.resource_type();
        let matches = resource_type.child(ns, name).is_some();
        ensure!(
            !matches || resource_type.child(DAV, "collection").is_some(),
            "DAV resource has an invalid collection type"
        );
        Ok(matches)
    }

    fn collection(&self, url: Url, row: &Row) -> Collection {
        let name = row
            .property(DAV, "displayname")
            .and_then(|value| value.value().ok())
            .filter(|value| !value.is_empty())
            .unwrap_or(self.kind.collection_name())
            .chars()
            .take(256)
            .collect();
        let color = row
            .property(ICAL, "calendar-color")
            .and_then(|value| value.value().ok())
            .and_then(|value| value.get(..7))
            .filter(|value| {
                value.starts_with('#') && value.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
            })
            .map(str::to_owned);
        let writable = row
            .property(DAV, "current-user-privilege-set")
            .is_some_and(|privileges| {
                privileges
                    .children
                    .iter()
                    .filter(|item| item.is(DAV, "privilege"))
                    .any(|privilege| {
                        ["all", "write", "write-content", "bind", "unbind"]
                            .iter()
                            .any(|name| privilege.child(DAV, name).is_some())
                    })
            });
        Collection {
            url: directory_url(&url),
            name,
            color,
            writable,
            sync_token: row
                .property(DAV, "sync-token")
                .and_then(|p| p.value().ok())
                .filter(|v| !v.is_empty() && v.len() <= 4096)
                .map(str::to_owned),
        }
    }

    pub(super) async fn inventory(&self, collection: &Url) -> Result<Vec<RemoteObject>> {
        let report = match self.kind {
            Kind::Caldav => CALENDAR_REPORT,
            Kind::Carddav => CONTACT_REPORT,
        };
        let response = self
            .request(
                collection,
                Method::from_bytes(b"REPORT")?,
                Some(("1", report)),
                None,
            )
            .await?;
        let mut seen = HashSet::new();
        let mut objects = Vec::new();
        for row in multistatus(response).await? {
            let url = self.target(&directory_url(collection), &row.href)?;
            ensure!(
                direct_child(collection, &url) && !url.path().ends_with('/'),
                "DAV report returned a resource outside its collection"
            );
            ensure!(
                seen.insert(url.clone()),
                "DAV report returned a duplicate resource"
            );
            let etag = match row.property(DAV, "getetag") {
                Some(node) => Some(parse_etag(node.value()?)?.to_owned()),
                None if row
                    .missing
                    .iter()
                    .any(|property| property.is(DAV, "getetag")) =>
                {
                    None
                }
                None => bail!("DAV report omitted an ETag property status"),
            };
            objects.push(RemoteObject { url, etag });
        }
        Ok(objects)
    }

    pub(super) async fn free_busy_report(
        &self,
        collection: &Url,
        start: i64,
        end: i64,
    ) -> Result<Response> {
        ensure!(
            self.kind == Kind::Caldav,
            "free-busy reports require a CalDAV collection"
        );
        let start = super::calendar::basic_datetime(start);
        let end = super::calendar::basic_datetime(end);
        let body = format!(
            r#"<c:free-busy-query xmlns:c="urn:ietf:params:xml:ns:caldav"><c:time-range start="{start}Z" end="{end}Z"/></c:free-busy-query>"#
        );
        let request = self
            .request_builder(collection, Method::from_bytes(b"REPORT")?)
            .await?
            .header("Depth", "1")
            .header(CONTENT_TYPE, "application/xml; charset=utf-8")
            .header(ACCEPT, "text/calendar")
            .body(body);
        send(request).await
    }

    pub(super) async fn fetch(&self, object: &RemoteObject) -> Result<(Option<String>, String)> {
        self.fetch_bounded(object, MAX_OBJECT).await
    }

    pub(super) async fn fetch_bounded(
        &self,
        object: &RemoteObject,
        limit: usize,
    ) -> Result<(Option<String>, String)> {
        let expected = object.etag.as_deref();
        let strong = expected.filter(|tag| !tag.starts_with("W/"));
        let response = self.request(&object.url, Method::GET, None, strong).await?;
        if response.status() != StatusCode::OK {
            return Err(ObjectHttpStatus(response.status()).into());
        }
        let received = response
            .headers()
            .get(ETAG)
            .map(|header| parse_etag(header.to_str().context("invalid DAV object ETag")?))
            .transpose()?;
        ensure!(
            expected.zip(received).is_none_or(|(a, b)| a == b),
            "DAV object changed during sync"
        );
        let etag = received.or(strong).map(str::to_owned);
        let raw = String::from_utf8(read_body(response, limit.min(MAX_OBJECT)).await?)
            .context("DAV object is not UTF-8")?;
        Ok((etag, raw))
    }
}

async fn send(request: reqwest::RequestBuilder) -> Result<Response> {
    // reqwest's text names the URL; the log keeps only what kind of failure it was.
    request
        .send()
        .await
        .map_err(|error| Fixed::replacing("DAV request failed", &error).into())
}

pub(super) fn response_etag(response: &Response) -> Option<&str> {
    let tag = response.headers().get(ETAG)?.to_str().ok()?;
    parse_etag(tag).ok()
}

pub(super) fn strong_etag(tag: &str) -> Option<&str> {
    parse_etag(tag).ok().filter(|tag| !tag.starts_with("W/"))
}

fn directory_url(url: &Url) -> Url {
    let mut directory = url.clone();
    if let Ok(mut segments) = directory.path_segments_mut() {
        segments.pop_if_empty().push("");
    }
    directory
}

pub(super) fn same_resource(a: &Url, b: &Url) -> bool {
    a.origin() == b.origin() && a.path().trim_end_matches('/') == b.path().trim_end_matches('/')
}

fn direct_child(parent: &Url, child: &Url) -> bool {
    let parent = directory_url(parent);
    child
        .path()
        .strip_prefix(parent.path())
        .is_some_and(|tail| {
            let name = tail.strip_suffix('/').unwrap_or(tail);
            !name.is_empty() && !name.contains('/')
        })
}

pub(super) fn parse_etag(tag: &str) -> Result<&str> {
    let value = tag.strip_prefix("W/").unwrap_or(tag);
    ensure!(
        tag.len() <= 512
            && value
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .is_some_and(|inner| {
                    inner.bytes().all(|byte| matches!(byte, 0x21 | 0x23..=0x7e))
                }),
        "invalid DAV ETag"
    );
    Ok(tag)
}

pub(super) async fn read_body(mut response: Response, max: usize) -> Result<Vec<u8>> {
    ensure!(
        response.content_length().is_none_or(|n| n <= max as u64),
        "DAV response exceeds its size limit"
    );
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| anyhow::anyhow!("DAV response body was interrupted"))?
    {
        ensure!(
            body.len() + chunk.len() <= max,
            "DAV response exceeds its size limit"
        );
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

pub(super) struct Node {
    pub(super) namespace: String,
    pub(super) name: String,
    pub(super) text: String,
    pub(super) children: Vec<Node>,
    attributes: Vec<(String, String)>,
}

impl Node {
    pub(super) fn is(&self, namespace: &str, name: &str) -> bool {
        self.namespace == namespace && self.name == name
    }

    pub(super) fn child(&self, namespace: &str, name: &str) -> Option<&Node> {
        self.children.iter().find(|node| node.is(namespace, name))
    }

    pub(super) fn required(&self, namespace: &str, name: &str) -> Result<&Node> {
        let mut nodes = self.children.iter().filter(|node| node.is(namespace, name));
        let node = nodes.next().context("DAV XML omitted a required element")?;
        ensure!(
            nodes.next().is_none(),
            "DAV XML repeated a singular element"
        );
        Ok(node)
    }

    pub(super) fn value(&self) -> Result<&str> {
        ensure!(self.children.is_empty(), "invalid nested DAV element");
        Ok(self.text.trim())
    }

    pub(super) fn attribute(&self, name: &str) -> Option<&str> {
        self.attributes
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }
}

pub(super) struct Row {
    pub(super) href: String,
    properties: Vec<Node>,
    missing: Vec<Node>,
}

impl Row {
    pub(super) fn property(&self, namespace: &str, name: &str) -> Option<&Node> {
        self.properties.iter().find(|node| node.is(namespace, name))
    }
}

pub(super) fn status(node: &Node) -> Result<u16> {
    let mut parts = node.value()?.split_ascii_whitespace();
    ensure!(
        parts
            .next()
            .is_some_and(|version| version.starts_with("HTTP/")),
        "invalid DAV status line"
    );
    let code = parts.next().context("missing DAV status code")?;
    ensure!(
        code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_digit()),
        "invalid DAV status code"
    );
    code.parse().context("invalid DAV status code")
}

fn response_row(response: Node) -> Result<Row> {
    let href = response.required(DAV, "href")?.value()?.to_owned();
    ensure!(
        response.text.trim().is_empty()
            && response.children.iter().all(|child| {
                ["href", "status", "propstat", "responsedescription"]
                    .iter()
                    .any(|name| child.is(DAV, name))
            }),
        "DAV response reported an error or an unsupported result"
    );
    if response.child(DAV, "status").is_some() {
        ensure!(
            status(response.required(DAV, "status")?)? == 200,
            "DAV response contains a failed resource"
        );
    }
    let mut row = Row {
        href,
        properties: Vec::new(),
        missing: Vec::new(),
    };
    let mut seen = HashSet::new();
    for propstat in response
        .children
        .into_iter()
        .filter(|node| node.is(DAV, "propstat"))
    {
        ensure!(
            propstat.text.trim().is_empty()
                && propstat.children.iter().all(|child| {
                    ["prop", "status", "responsedescription"]
                        .iter()
                        .any(|name| child.is(DAV, name))
                }),
            "DAV propstat reported an error"
        );
        let code = status(propstat.required(DAV, "status")?)?;
        if !matches!(code, 200 | 404) {
            return Err(ProviderStatus {
                request: "DAV property request",
                status: code,
            }
            .into());
        }
        propstat.required(DAV, "prop")?;
        for prop in propstat
            .children
            .into_iter()
            .filter(|node| node.is(DAV, "prop"))
        {
            ensure!(
                prop.text.trim().is_empty(),
                "DAV property group contains unexpected text"
            );
            for value in prop.children {
                ensure!(
                    seen.insert((value.namespace.clone(), value.name.clone())),
                    "DAV response repeated a property"
                );
                if code == 200 {
                    row.properties.push(value);
                } else {
                    row.missing.push(value);
                }
            }
        }
    }
    ensure!(!seen.is_empty(), "DAV response omitted property statuses");
    Ok(row)
}

pub(super) async fn multistatus(response: Response) -> Result<Vec<Row>> {
    if response.status() != StatusCode::MULTI_STATUS {
        return Err(ProviderStatus {
            request: "DAV XML request",
            status: response.status().as_u16(),
        }
        .into());
    }
    let bytes = read_body(response, MAX_XML).await?;
    parse_multistatus(&bytes)
}

fn parse_multistatus(body: &[u8]) -> Result<Vec<Row>> {
    multistatus_responses(body, false)?
        .into_iter()
        .map(response_row)
        .collect()
}

fn multistatus_responses(body: &[u8], capability_attributes: bool) -> Result<Vec<Node>> {
    let root = read_xml_document(body, capability_attributes)?;
    ensure!(
        root.is(DAV, "multistatus") && root.text.trim().is_empty(),
        "expected a DAV multistatus document"
    );
    let mut rows = Vec::new();
    for response in root.children {
        if response.is(DAV, "responsedescription") {
            continue;
        }
        ensure!(response.is(DAV, "response"), "DAV result may be incomplete");
        ensure!(rows.len() < MAX_ROWS, "DAV response has too many resources");
        rows.push(response);
    }
    Ok(rows)
}

fn read_xml_document(body: &[u8], capability_attributes: bool) -> Result<Node> {
    let text = std::str::from_utf8(body).context("DAV XML is not UTF-8")?;
    ensure!(
        text.chars().all(xml_character),
        "DAV XML contains an invalid character"
    );
    let mut reader = NsReader::from_str(text);
    let mut stack: Vec<Node> = Vec::new();
    let mut root = None;
    let mut nodes = 0;
    loop {
        let (ns, event) = reader
            .read_resolved_event()
            .map_err(|_| anyhow::anyhow!("malformed DAV XML"))?;
        match event {
            Event::Start(ref tag) | Event::Empty(ref tag) => {
                nodes += 1;
                ensure!(
                    stack.len() < 24 && nodes <= 100_000,
                    "DAV XML exceeds its structure limit"
                );
                let namespace = match ns {
                    ResolveResult::Bound(ns) => ns.as_ref().to_owned(),
                    ResolveResult::Unbound => String::new(),
                    ResolveResult::Unknown(_) => bail!("DAV XML uses an undeclared prefix"),
                };
                let mut attributes = Vec::new();
                if capability_attributes
                    && matches!(tag.local_name().as_ref(), "comp" | "address-data-type")
                {
                    for attribute in tag.attributes() {
                        let attribute = attribute?;
                        let key = attribute.key.as_ref();
                        if matches!(key, "name" | "content-type" | "version") {
                            let value = attribute.normalized_value(XmlVersion::Implicit1_0)?;
                            ensure!(
                                value.len() <= 512 && value.chars().all(xml_character),
                                "invalid DAV capability attribute"
                            );
                            attributes.push((key.to_owned(), value.into_owned()));
                        }
                    }
                }
                let node = Node {
                    namespace,
                    name: tag.local_name().as_ref().to_owned(),
                    text: String::new(),
                    children: Vec::new(),
                    attributes,
                };
                if matches!(event, Event::Start(_)) {
                    stack.push(node);
                } else {
                    append_node(&mut stack, &mut root, node)?;
                }
            }
            Event::End(_) => {
                let node = stack.pop().context("unexpected DAV XML close tag")?;
                append_node(&mut stack, &mut root, node)?;
            }
            Event::Text(text) => append_text(&mut stack, &text.xml10_content())?,
            Event::CData(text) => append_text(&mut stack, &text.xml10_content())?,
            Event::GeneralRef(reference) => {
                if let Some(character) = reference
                    .resolve_char_ref()
                    .map_err(|_| anyhow::anyhow!("invalid DAV XML character reference"))?
                {
                    ensure!(
                        xml_character(character),
                        "DAV XML contains an invalid character reference"
                    );
                    append_text(&mut stack, character.encode_utf8(&mut [0; 4]))?;
                } else {
                    let name = reference.as_ref();
                    let value =
                        resolve_predefined_entity(name).context("unknown DAV XML entity")?;
                    append_text(&mut stack, value)?;
                }
            }
            Event::Decl(_) | Event::Comment(_) | Event::PI(_) => {}
            Event::DocType(_) => bail!("DAV XML declarations may not define a document type"),
            Event::Eof => break,
        }
    }
    ensure!(stack.is_empty(), "DAV XML was incomplete");
    root.context("DAV XML was empty")
}

pub(super) fn xml_character(character: char) -> bool {
    matches!(character, '\t' | '\n' | '\r' | '\u{20}'..='\u{d7ff}' | '\u{e000}'..='\u{fffd}' | '\u{10000}'..='\u{10ffff}')
}

fn append_node(stack: &mut [Node], root: &mut Option<Node>, node: Node) -> Result<()> {
    if let Some(parent) = stack.last_mut() {
        parent.children.push(node);
    } else {
        ensure!(root.is_none(), "DAV XML has multiple roots");
        *root = Some(node);
    }
    Ok(())
}

fn append_text(stack: &mut [Node], value: &str) -> Result<()> {
    if let Some(node) = stack.last_mut() {
        node.text.push_str(value);
    } else {
        ensure!(
            value.trim().is_empty(),
            "unexpected text outside DAV XML document"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_dav_namespaces_and_standard_entity_references() {
        let rows = parse_multistatus(br#"<multistatus xmlns="DAV:"><response><href>/x.ics</href><propstat><prop><getetag>&quot;x&#49;&quot;</getetag></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>"#).unwrap();
        assert_eq!(rows[0].href, "/x.ics");
        assert_eq!(
            rows[0].property(DAV, "getetag").unwrap().value().unwrap(),
            "\"x1\""
        );
    }

    #[test]
    fn rejects_partial_results_malformed_xml_and_dtds() {
        for invalid in [
            br#"<d:multistatus xmlns:d="DAV:"><d:error><d:number-of-matches-within-limits/></d:error></d:multistatus>"#.as_slice(),
            br#"<d:multistatus xmlns:d="DAV:"><d:response>"#,
            br#"<!DOCTYPE multistatus [<!ENTITY x "not accepted">]><multistatus xmlns="DAV:"/>"#,
            br#"<d:multistatus xmlns:d="urn:not-dav"/>"#,
        ] {
            assert!(parse_multistatus(invalid).is_err());
        }
        assert!(
            parse_multistatus(br#"<multistatus xmlns="DAV:"/>"#)
                .unwrap()
                .is_empty()
        );
    }
}
