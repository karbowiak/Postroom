use anyhow::{Context, Result, ensure};
use jiff::{Timestamp, tz::TimeZone};

fn zone(name: &str) -> Result<TimeZone> {
    ensure!(
        !name.is_empty()
            && name.len() <= 128
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'_' | b'-' | b'+')),
        "Invalid calendar time zone."
    );
    TimeZone::get(name).context("Calendar time zone is unavailable.")
}

fn instant(seconds: i64) -> Result<Timestamp> {
    Timestamp::from_second(seconds).context("Calendar time is out of range.")
}

/// The zone's UTC offset in seconds at a Unix time.
pub(super) fn offset(zone_name: &str, utc: i64) -> Result<i32> {
    Ok(zone(zone_name)?.to_offset(instant(utc)?).seconds())
}

/// The Unix time of a wall-clock time (as seconds since the local epoch) in the zone.
pub(super) fn to_utc(zone_name: &str, civil: i64) -> Result<i64> {
    let local = instant(civil)?.to_zoned_datetime(TimeZone::UTC).datetime();
    // RFC 5545 uses the offset before a forward transition when a local time
    // falls into the gap, and the first occurrence when clocks move backward:
    // jiff's "compatible" disambiguation.
    let utc = zone(zone_name)?
        .to_ambiguous_timestamp(local)
        .compatible()
        .context("Calendar time is out of range.")?;
    Ok(utc.as_second())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn civil(text: &str) -> i64 {
        let local: jiff::civil::DateTime = text.parse().unwrap();
        local
            .to_zoned_datetime(TimeZone::UTC)
            .unwrap()
            .timestamp()
            .as_second()
    }

    fn utc(text: &str) -> i64 {
        text.parse::<Timestamp>().unwrap().as_second()
    }

    #[test]
    fn converts_named_zone_times() {
        let zone = "Europe/Copenhagen";
        assert_eq!(
            to_utc(zone, civil("2026-01-15T09:00")).unwrap(),
            utc("2026-01-15T08:00Z")
        );
        assert_eq!(
            to_utc(zone, civil("2026-07-15T09:00")).unwrap(),
            utc("2026-07-15T07:00Z")
        );
        // In the spring gap the offset before the transition applies: 02:30 +01:00.
        assert_eq!(
            to_utc(zone, civil("2026-03-29T02:30")).unwrap(),
            utc("2026-03-29T01:30Z")
        );
        // In the autumn fold the first occurrence applies: 02:30 +02:00.
        assert_eq!(
            to_utc(zone, civil("2026-10-25T02:30")).unwrap(),
            utc("2026-10-25T00:30Z")
        );
        // Past the last explicit transition in compact zone data, the zone's rule still applies.
        assert_eq!(offset(zone, utc("2090-07-01T12:00Z")).unwrap(), 7200);
        assert_eq!(offset(zone, utc("2090-01-01T12:00Z")).unwrap(), 3600);
    }

    #[test]
    fn rejects_unknown_or_malformed_zones() {
        assert!(offset("../etc/passwd", 0).is_err());
        assert!(offset("Mars/Olympus_Mons", 0).is_err());
        assert!(offset("", 0).is_err());
    }
}
