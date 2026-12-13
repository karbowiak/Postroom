use std::{
    borrow::Cow,
    collections::{BTreeSet, HashMap, HashSet},
    sync::{Arc, LazyLock, Mutex},
};

use ammonia::{Builder, UrlRelative};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use mail_parser::{HeaderName, Message, PartKind};
use sha2::{Digest, Sha256};
use url::{Host, Url};

use super::media::{MAX_IMAGE_INPUT, raster};

const HTML_LIMIT: usize = 2 * 1024 * 1024;
const OUTPUT_LIMIT: usize = 12 * 1024 * 1024;
const CID_COUNT: usize = 40;
const CID_BYTES: usize = 6 * 1024 * 1024;
const IMAGE_REFERENCES: usize = 200;
const IMAGE_ORIGINS: usize = 16;
const OUTPUT_FALLBACK: &str =
    "This message is too large to show formatted. Showing the text version.";
// Mail is written for paper: a white page, as other mail apps show it, whatever the app's mode.
const CANVAS: &str = "html{color-scheme:light;background:#fff}body{margin:0;padding:16px;font:14px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}img,table{max-width:100%}img{height:auto}pre{white-space:pre-wrap}@media(max-width:480px){body{padding:12px}}";
const BRIDGE: &str = include_str!("bridge.js");
static BRIDGE_HASH: LazyLock<String> =
    LazyLock::new(|| STANDARD.encode(Sha256::digest(BRIDGE.as_bytes())));

#[derive(Default)]
pub(super) struct Document {
    pub html: Option<String>,
    pub external_count: usize,
    pub failed: usize,
    pub fallback: Option<&'static str>,
    pub image_origins: Vec<String>,
}

/// The frame's Content-Security-Policy header: sandboxed, framed only by Postroom, and the fetch policy.
pub(super) fn csp(image_origins: &[String]) -> String {
    format!(
        "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'self'; {}",
        fetch_policy(image_origins)
    )
}

/// What a rendered document may load: only the bridge script, inline styles, and embedded images
/// or those from the allowed origins.
fn fetch_policy(image_origins: &[String]) -> String {
    let remote = image_origins
        .iter()
        .map(|origin| format!(" {origin}"))
        .collect::<String>();
    format!(
        "default-src 'none'; script-src 'sha256-{}'; script-src-attr 'none'; style-src 'unsafe-inline'; img-src data:{remote}; \
         font-src 'none'; connect-src 'none'; media-src 'none'; frame-src 'none'; \
         object-src 'none'; base-uri 'none'; form-action 'none'",
        *BRIDGE_HASH,
    )
}

#[derive(Clone)]
pub(super) struct Bridge {
    pub token: String,
    pub origin: &'static str,
}

fn escape_attr(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

pub(super) fn html_body<'a>(message: &'a Message<'_>) -> Option<Cow<'a, str>> {
    message
        .html_body()
        .next()
        .filter(|part| matches!(part.kind(), PartKind::Html))?
        .text()
}

struct CidPart {
    mime: String,
    bytes: Vec<u8>,
}

#[derive(Default)]
struct Assets {
    cid: HashMap<String, Option<CidPart>>,
    encoded: HashMap<String, Option<String>>,
    remote: HashSet<String>,
    origins: BTreeSet<String>,
    references: usize,
    failed: usize,
    expansions: usize,
    too_large: bool,
}

fn cid_key(value: &str, from_url: bool) -> Option<String> {
    let mut value = value.trim().as_bytes();
    if value.len() > 1024 {
        return None;
    }
    let mut decoded = Vec::with_capacity(value.len());
    while let Some((&head, tail)) = value.split_first() {
        if from_url && head == b'%' {
            let hex = str::from_utf8(tail.get(..2)?).ok()?;
            decoded.push(u8::from_str_radix(hex, 16).ok()?);
            value = &tail[2..];
        } else {
            decoded.push(head);
            value = tail;
        }
    }
    let decoded = str::from_utf8(&decoded).ok()?.trim();
    let key = decoded
        .strip_prefix('<')
        .and_then(|inner| inner.strip_suffix('>'))
        .unwrap_or(decoded);
    (!key.is_empty() && !key.chars().any(|c| c.is_control() || c.is_whitespace()))
        .then(|| key.to_owned())
}

fn cid_parts(message: &Message<'_>) -> HashMap<String, Option<CidPart>> {
    let mut parts = HashMap::new();
    let mut bytes = 0;
    for (index, part) in super::file_parts(message)
        .into_iter()
        .filter(|part| part.content_id().is_some())
        .enumerate()
    {
        // An over-limit set could conceal another copy of an earlier CID.
        if index >= CID_COUNT {
            return HashMap::new();
        }
        let Some(key) = part.content_id().and_then(|value| cid_key(value, false)) else {
            continue;
        };
        if let Some(existing) = parts.get_mut(&key) {
            *existing = None;
            continue;
        }
        let body = part.decoded();
        let candidate = part.content_type().and_then(|media| {
            if body.len() > MAX_IMAGE_INPUT
                || bytes + body.len() > CID_BYTES
                || media.ctype() != "image"
            {
                return None;
            }
            let mime = format!("image/{}", media.subtype()?);
            bytes += body.len();
            Some(CidPart {
                mime,
                bytes: body.to_vec(),
            })
        });
        parts.insert(key, candidate);
    }
    parts
}

fn resolve(value: &str, base: Option<&Url>) -> Option<Url> {
    if value.len() > 8192 || value.contains('\\') || value.chars().any(char::is_control) {
        return None;
    }
    let value = value.trim();
    if value.is_empty() || value.starts_with('#') {
        return None;
    }
    let url = Url::options().base_url(base).parse(value).ok()?;
    (url.username().is_empty() && url.password().is_none()).then_some(url)
}

fn remote_url(value: &str, base: Option<&Url>) -> Option<Url> {
    let mut url = resolve(value, base)?;
    let Host::Domain(host) = url.host()? else {
        return None;
    };
    let host = super::reporter::domain(host)?;
    let public_name = host.contains('.')
        && ![
            ".localhost",
            ".local",
            ".internal",
            ".lan",
            ".home",
            ".onion",
        ]
        .iter()
        .any(|suffix| host.ends_with(suffix));
    if url.scheme() != "https" || url.port().is_some() || !public_name {
        return None;
    }
    url.set_host(Some(&host)).ok()?;
    url.set_fragment(None);
    Some(url)
}

fn raster_url(bytes: &[u8], mime: &str) -> Option<String> {
    raster(bytes, mime, false)
        .map(|webp| format!("data:image/webp;base64,{}", STANDARD.encode(webp)))
}

fn data_url(value: &str) -> Option<String> {
    let tail = value.get(5..)?;
    let (meta, data) = tail.split_once(',')?;
    let (mime, encoding) = meta.split_once(';')?;
    if !encoding.eq_ignore_ascii_case("base64") || data.len() > MAX_IMAGE_INPUT.div_ceil(3) * 4 {
        return None;
    }
    raster_url(&STANDARD.decode(data).ok()?, mime)
}

impl Assets {
    fn image(
        &mut self,
        value: &str,
        base: Option<&Url>,
        external: bool,
        parent: Option<&str>,
    ) -> Option<String> {
        if self.references >= IMAGE_REFERENCES {
            self.failed += 1;
            return None;
        }
        self.references += 1;
        let scheme = value.split_once(':').map_or("", |(scheme, _)| scheme);
        let displayed = if scheme.eq_ignore_ascii_case("cid") {
            cid_key(value.get(4..)?, true).and_then(|key| {
                self.encoded
                    .entry(key.clone())
                    .or_insert_with(|| {
                        let part = self.cid.get(&key)?.as_ref()?;
                        raster_url(&part.bytes, &part.mime)
                    })
                    .clone()
            })
        } else if scheme.eq_ignore_ascii_case("data") {
            data_url(value)
        } else if let Some(url) = remote_url(value, base) {
            let origin = url.origin().ascii_serialization();
            if parent == Some(origin.as_str()) {
                self.failed += 1;
                return None;
            }
            let url = String::from(url);
            self.remote.insert(url.clone());
            if !external {
                return None;
            }
            if self.origins.len() >= IMAGE_ORIGINS && !self.origins.contains(&origin) {
                self.failed += 1;
                return None;
            }
            self.origins.insert(origin);
            return Some(url);
        } else {
            None
        };
        if let Some(url) = &displayed {
            self.expansions += url.len();
            if self.expansions > OUTPUT_LIMIT {
                self.too_large = true;
                return None;
            }
        } else {
            self.failed += 1;
        }
        displayed
    }
}

fn style(value: &str) -> Option<String> {
    const PROPERTIES: &[&str] = &[
        "background-color",
        "border",
        "border-bottom",
        "border-collapse",
        "border-color",
        "border-radius",
        "border-spacing",
        "border-style",
        "border-top",
        "border-width",
        "color",
        "font-family",
        "font-size",
        "font-style",
        "font-weight",
        "height",
        "letter-spacing",
        "line-height",
        "margin",
        "margin-bottom",
        "margin-left",
        "margin-right",
        "margin-top",
        "max-width",
        "min-width",
        "padding",
        "padding-bottom",
        "padding-left",
        "padding-right",
        "padding-top",
        "text-align",
        "text-decoration",
        "text-transform",
        "vertical-align",
        "white-space",
        "width",
        "word-break",
    ];
    let safe: Vec<_> = value
        .split(';')
        .filter_map(|decl| {
            let (property, value) = decl.split_once(':')?;
            let property = property.trim().to_ascii_lowercase();
            let value = value.trim();
            // Only literal CSS keywords, numbers, colors and lists are supported.
            if !PROPERTIES.contains(&property.as_str())
                || value.is_empty()
                || value.len() > 120
                || !value.bytes().all(|c| {
                    c.is_ascii_alphanumeric()
                        || matches!(c, b' ' | b'.' | b'-' | b'%' | b'#' | b',')
                })
            {
                return None;
            }
            Some(format!("{property}:{value}"))
        })
        .collect();
    (!safe.is_empty()).then(|| safe.join(";"))
}

pub(super) fn render(message: &Message<'_>, external: bool, bridge: Option<&Bridge>) -> Document {
    let mut document = sanitize(message, external, bridge.map(|bridge| bridge.origin));
    document.html = document
        .html
        .take()
        .map(|cleaned| page(&cleaned, bridge, None));
    document
}

/// The frame's document for an app's own web view, which has no response header: the policy is a
/// meta element, and the bridge posts through the web view's `window.nsh`. Remote images keep their
/// public https address only when `external` allows them.
pub(super) fn render_native(message: &Message<'_>, external: bool, bridge: &Bridge) -> Document {
    let mut document = sanitize(message, external, Some(bridge.origin));
    let policy = fetch_policy(&document.image_origins);
    document.html = document
        .html
        .take()
        .map(|cleaned| page(&cleaned, Some(bridge), Some(&policy)));
    document
}

fn page(cleaned: &str, bridge: Option<&Bridge>, policy: Option<&str>) -> String {
    let policy = policy
        .map(|policy| {
            format!(
                "<meta http-equiv=\"Content-Security-Policy\" content=\"{}\">",
                escape_attr(policy)
            )
        })
        .unwrap_or_default();
    let script = bridge.map(|bridge| format!(
        "<script data-postroom-shortcuts=\"{}\" data-postroom-origin=\"{}\">{BRIDGE}</script>",
        escape_attr(&bridge.token), escape_attr(bridge.origin),
    )).unwrap_or_default();
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\">{policy}<meta name=\"referrer\" content=\"no-referrer\">\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><style>{CANVAS}</style>{script}\
         </head><body>{cleaned}</body></html>"
    )
}

fn sanitize(message: &Message<'_>, external: bool, parent: Option<&'static str>) -> Document {
    let Some(html) = html_body(message).filter(|html| !html.trim().is_empty()) else {
        return Document::default();
    };
    if html.len() > HTML_LIMIT {
        return Document {
            fallback: Some(OUTPUT_FALLBACK),
            ..Document::default()
        };
    }

    let base = ["Content-Base", "Content-Location"]
        .into_iter()
        .find_map(|name| {
            let field = message.headers().get(HeaderName::from(name))?;
            remote_url(std::str::from_utf8(field.raw_value()).ok()?.trim(), None)
        });
    let assets = Arc::new(Mutex::new(Assets {
        cid: cid_parts(message),
        ..Assets::default()
    }));
    let used = Arc::clone(&assets);
    let mut cleaner = Builder::default();
    cleaner
        .tags(
            [
                "a",
                "abbr",
                "b",
                "bdi",
                "bdo",
                "blockquote",
                "br",
                "caption",
                "center",
                "code",
                "col",
                "colgroup",
                "dd",
                "del",
                "div",
                "dl",
                "dt",
                "em",
                "figcaption",
                "figure",
                "font",
                "h1",
                "h2",
                "h3",
                "h4",
                "h5",
                "h6",
                "hr",
                "i",
                "img",
                "ins",
                "li",
                "ol",
                "p",
                "pre",
                "s",
                "small",
                "span",
                "strong",
                "sub",
                "sup",
                "table",
                "tbody",
                "td",
                "tfoot",
                "th",
                "thead",
                "tr",
                "u",
                "ul",
            ]
            .into(),
        )
        .add_clean_content_tags([
            "embed", "iframe", "math", "noscript", "object", "option", "svg", "template",
            "textarea", "xmp",
        ])
        .generic_attributes(
            [
                "align",
                "aria-label",
                "bgcolor",
                "dir",
                "height",
                "lang",
                "role",
                "style",
                "title",
                "valign",
                "width",
            ]
            .into(),
        )
        .tag_attributes(
            [
                ("a", ["href"].into()),
                ("img", ["alt", "src"].into()),
                ("font", ["color", "face", "size"].into()),
                ("table", ["border", "cellpadding", "cellspacing"].into()),
                ("td", ["colspan", "rowspan"].into()),
                ("th", ["colspan", "rowspan", "scope"].into()),
            ]
            .into(),
        )
        .set_tag_attribute_value("a", "target", "_blank")
        .set_tag_attribute_value("img", "referrerpolicy", "no-referrer")
        .link_rel(Some("noopener noreferrer"))
        .url_schemes(["cid", "data", "http", "https", "mailto", "tel"].into())
        .url_relative(UrlRelative::PassThrough)
        .attribute_filter(move |tag, attribute, value| match (tag, attribute) {
            ("a", "href") => {
                let url = resolve(value, base.as_ref())?;
                matches!(url.scheme(), "http" | "https" | "mailto" | "tel")
                    .then(|| Cow::Owned(String::from(url)))
            }
            ("a", "title") => None,
            ("img", "src") => used
                .lock()
                .ok()?
                .image(value.trim(), base.as_ref(), external, parent)
                .map(Cow::Owned),
            (_, "style") => style(value).map(Cow::Owned),
            _ => Some(Cow::Borrowed(value)),
        });
    let cleaned = cleaner.clean(&html).to_string();
    let assets = assets
        .lock()
        .expect("resource accounting runs on the render thread");
    let mut document = Document {
        external_count: assets.remote.len(),
        failed: assets.failed,
        image_origins: assets.origins.iter().cloned().collect(),
        ..Document::default()
    };
    if assets.too_large || cleaned.len() + BRIDGE.len() + 1024 > OUTPUT_LIMIT {
        document.fallback = Some(OUTPUT_FALLBACK);
    } else if !cleaned.trim().is_empty() {
        document.html = Some(cleaned);
    }
    document
}
