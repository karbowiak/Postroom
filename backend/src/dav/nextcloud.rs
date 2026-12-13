use url::Url;

use super::{invalid, transport};
use crate::api::ApiError;

pub(crate) mod trash;

fn dav_url(mut url: Url) -> Result<Url, ApiError> {
    let direct = url
        .path()
        .trim_end_matches('/')
        .ends_with("/remote.php/dav");
    {
        let mut path = url
            .path_segments_mut()
            .map_err(|()| invalid("Invalid Nextcloud URL."))?;
        path.pop_if_empty();
        if !direct {
            path.extend(["remote.php", "dav"]);
        }
        path.push("");
    }
    transport::service_url(url.as_str()).map_err(|error| invalid(error.to_string()))
}

pub(crate) fn nextcloud_urls(raw: &str) -> Result<(Url, Url), ApiError> {
    let site = transport::service_url(raw).map_err(|error| invalid(error.to_string()))?;
    let endpoint = dav_url(site.clone())?;
    Ok((site, endpoint))
}
