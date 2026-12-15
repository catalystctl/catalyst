//! Wall-clock helpers shared by the agent.
//!
//! Direct date handling uses the maintained `time` crate; `chrono` remains
//! only as a transitive dependency of `russh-sftp`.

use time::format_description::well_known::Rfc3339;
use time::{OffsetDateTime, UtcOffset};

/// Current Unix time in milliseconds (the agent's wire timestamp format).
pub(crate) fn now_millis() -> i64 {
    (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

/// Current UTC time formatted as RFC 3339.
pub(crate) fn now_rfc3339() -> String {
    format_rfc3339(OffsetDateTime::now_utc())
}

/// Format an `OffsetDateTime` as RFC 3339 (empty string if formatting fails).
/// UTC renders as `+00:00` (chrono's historical output) rather than `Z` so the
/// wire strings the panel parses keep their existing spelling.
pub(crate) fn format_rfc3339(dt: OffsetDateTime) -> String {
    let formatted = dt.format(&Rfc3339).unwrap_or_default();
    match formatted.strip_suffix('Z') {
        Some(prefix) => format!("{prefix}+00:00"),
        None => formatted,
    }
}

/// Parse an RFC 3339 timestamp, preserving its offset.
pub(crate) fn parse_rfc3339(value: &str) -> Option<OffsetDateTime> {
    OffsetDateTime::parse(value, &Rfc3339).ok()
}

/// Parse an RFC 3339 timestamp and normalize it to UTC for comparisons.
pub(crate) fn parse_rfc3339_utc(value: &str) -> Option<OffsetDateTime> {
    parse_rfc3339(value).map(|dt| dt.to_offset(UtcOffset::UTC))
}

/// Convert Unix seconds to a UTC timestamp.
pub(crate) fn from_unix_timestamp(secs: i64) -> Option<OffsetDateTime> {
    OffsetDateTime::from_unix_timestamp(secs).ok()
}

/// Convert Unix microseconds to a UTC timestamp.
pub(crate) fn from_unix_timestamp_micros(micros: i64) -> Option<OffsetDateTime> {
    OffsetDateTime::from_unix_timestamp_nanos(micros as i128 * 1_000)
        .ok()
        .map(|dt| dt.to_offset(UtcOffset::UTC))
}
