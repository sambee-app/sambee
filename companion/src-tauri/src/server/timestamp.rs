use std::borrow::Cow;
use std::cmp::Ordering;
use std::fmt::Write as _;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use thiserror::Error;
use time::format_description::well_known::Rfc3339;
use time::macros::format_description;
use time::{OffsetDateTime, PrimitiveDateTime, UtcOffset};

const NANOS_PER_SECOND: u32 = 1_000_000_000;

/// A UTC instant with the timestamp formats used by Companion's API, disk state and ZIP manifests.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct UtcTimestamp {
    value: OffsetDateTime,
    // Store second 60 as second 59 plus a flag to retain its fraction and ordering.
    leap_second: bool,
}

#[derive(Debug, Error)]
pub(super) enum TimestampError {
    #[error("expected an RFC 3339 date and time")]
    InvalidSyntax,
    #[error("{0}")]
    Parse(#[from] time::error::Parse),
    #[error("timestamp is outside the supported UTC date range")]
    OutOfRange,
    #[error("timestamp is outside the system clock range")]
    SystemTimeOutOfRange,
    #[error("timestamp must have a zero UTC offset")]
    NonUtcOffset,
}

impl UtcTimestamp {
    fn new(value: OffsetDateTime) -> Self {
        Self { value, leap_second: false }
    }

    pub(super) fn now() -> Self {
        Self::new(OffsetDateTime::now_utc())
    }

    pub(super) fn as_offset_datetime(self) -> OffsetDateTime {
        self.value
    }

    pub(super) fn from_unix_parts(seconds: i64, nanoseconds: u32) -> Option<Self> {
        let leap_second = nanoseconds >= NANOS_PER_SECOND && seconds.rem_euclid(60) == 59;
        let fraction = if leap_second { nanoseconds - NANOS_PER_SECOND } else { nanoseconds };
        match OffsetDateTime::from_unix_timestamp(seconds).and_then(|value| value.replace_nanosecond(fraction)) {
            Ok(value) => Some(Self { value, leap_second }),
            Err(error) => {
                log::warn!("Cannot represent filesystem timestamp ({seconds} seconds, {nanoseconds} nanoseconds): {error}");
                None
            }
        }
    }

    pub(super) fn from_system_time(time: SystemTime) -> Option<Self> {
        // A Duration's nanosecond count always fits in i128.
        let nanos = match time.duration_since(UNIX_EPOCH) {
            Ok(duration) => duration.as_nanos() as i128,
            Err(error) => -(error.duration().as_nanos() as i128),
        };
        match OffsetDateTime::from_unix_timestamp_nanos(nanos) {
            Ok(value) => Some(Self::new(value)),
            Err(error) => {
                log::warn!("Cannot represent filesystem timestamp ({nanos} nanoseconds from the Unix epoch): {error}");
                None
            }
        }
    }

    pub(super) fn to_system_time(self) -> Result<SystemTime, TimestampError> {
        let mut duration = self.value - OffsetDateTime::UNIX_EPOCH;
        if self.leap_second {
            duration += time::Duration::SECOND;
        }
        let result = if duration.is_negative() {
            UNIX_EPOCH.checked_sub(duration.unsigned_abs())
        } else {
            UNIX_EPOCH.checked_add(duration.unsigned_abs())
        };
        result.ok_or(TimestampError::SystemTimeOutOfRange)
    }

    pub(super) fn parse(input: &str) -> Result<Self, TimestampError> {
        Self::parse_inner(input, false, false)
    }

    pub(super) fn parse_zero_offset(input: &str) -> Result<Self, TimestampError> {
        Self::parse_inner(input, true, false)
    }

    fn parse_inner(input: &str, require_zero_offset: bool, allow_expanded_year: bool) -> Result<Self, TimestampError> {
        // UTC normalization can produce an expanded year even from a four-digit input.
        let expanded_year = allow_expanded_year && input.starts_with(['+', '-']);
        let year_len = if expanded_year {
            input[1..].find('-').ok_or(TimestampError::InvalidSyntax)? + 1
        } else {
            4
        };
        let separator = year_len + "-MM-DD".len();
        if !matches!(input.as_bytes().get(separator), Some(b'T' | b't' | b' ')) {
            return Err(TimestampError::InvalidSyntax);
        }

        let seconds = separator + "THH:MM:".len()..separator + "THH:MM:SS".len();
        let leap_second = input.as_bytes().get(seconds.clone()) == Some(b"60");
        let mut input = Cow::Borrowed(input);
        if let Some(sign) = input.rfind('\u{2212}').filter(|&sign| sign >= seconds.end) {
            input.to_mut().replace_range(sign..sign + '\u{2212}'.len_utf8(), "-");
        }
        if leap_second {
            input.to_mut().replace_range(seconds, "59");
        }
        let value = if expanded_year {
            PrimitiveDateTime::parse(
                &input,
                format_description!(
                    "[year sign:mandatory range:extended]-[month]-[day]T[hour]:[minute]:[second][optional [.[subsecond]]]Z"
                ),
            )?
            .assume_utc()
        } else {
            OffsetDateTime::parse(&input, &Rfc3339)?
        };

        if require_zero_offset && !value.offset().is_utc() {
            return Err(TimestampError::NonUtcOffset);
        }
        let value = value.checked_to_offset(UtcOffset::UTC).ok_or(TimestampError::OutOfRange)?;
        Ok(Self { value, leap_second })
    }

    pub(super) fn format_with_numeric_offset(self) -> String {
        self.format("+00:00", true)
    }

    pub(super) fn format_whole_seconds(self) -> String {
        self.format("Z", false)
    }

    fn format(self, suffix: &str, with_fraction: bool) -> String {
        let (year, month, day) = self.value.to_calendar_date();
        let (hour, minute, second, nanos) = self.value.to_hms_nano();
        let year = match year {
            ..0 => format!("-{:04}", year.unsigned_abs()),
            0..=9999 => format!("{year:04}"),
            _ => format!("+{year}"),
        };
        let second = if self.leap_second { 60 } else { second };
        let mut result = format!("{year}-{:02}-{day:02}T{hour:02}:{minute:02}:{second:02}", u8::from(month));
        if with_fraction && nanos != 0 {
            if nanos.is_multiple_of(1_000_000) {
                write!(result, ".{:03}", nanos / 1_000_000)
            } else if nanos.is_multiple_of(1_000) {
                write!(result, ".{:06}", nanos / 1_000)
            } else {
                write!(result, ".{nanos:09}")
            }
            .expect("Writing to a String cannot fail");
        }
        result.push_str(suffix);
        result
    }
}

impl From<PrimitiveDateTime> for UtcTimestamp {
    fn from(value: PrimitiveDateTime) -> Self {
        Self::new(value.assume_utc())
    }
}

impl Ord for UtcTimestamp {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.value.unix_timestamp(), self.leap_second, self.value.nanosecond()).cmp(&(
            other.value.unix_timestamp(),
            other.leap_second,
            other.value.nanosecond(),
        ))
    }
}

impl PartialOrd for UtcTimestamp {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Serialize for UtcTimestamp {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.format("Z", true))
    }
}

impl<'de> Deserialize<'de> for UtcTimestamp {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = String::deserialize(deserializer)?;
        Self::parse_inner(&value, false, true).map_err(serde::de::Error::custom)
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn filesystem_timestamp_preserves_a_fraction_before_the_epoch() {
        // Windows SystemTime has 100 ns resolution.
        let time = UNIX_EPOCH.checked_sub(Duration::from_nanos(100)).unwrap();
        let timestamp = UtcTimestamp::from_system_time(time).unwrap();
        assert_eq!(timestamp.format_with_numeric_offset(), "1969-12-31T23:59:59.999999900+00:00");
        assert_eq!(timestamp.to_system_time().unwrap(), time);
        assert_eq!(
            UtcTimestamp::from_unix_parts(-1, 999_999_999).unwrap().format_with_numeric_offset(),
            "1969-12-31T23:59:59.999999999+00:00"
        );
    }

    #[test]
    fn timestamps_outside_the_supported_range_are_not_usable() {
        assert!(UtcTimestamp::from_unix_parts(i64::MAX, 0).is_none());
        assert!(UtcTimestamp::from_unix_parts(0, NANOS_PER_SECOND).is_none());
        if let Some(far_future) = UNIX_EPOCH.checked_add(Duration::from_secs(40_000_000_000_000)) {
            assert!(UtcTimestamp::from_system_time(far_future).is_none());
        }
        let expanded = UtcTimestamp::parse("9999-12-31T23:59:59-01:00").unwrap();
        assert_eq!(expanded.format_whole_seconds(), "+10000-01-01T00:59:59Z");
    }

    #[test]
    fn leap_second_orders_between_the_adjacent_seconds() {
        let regular = UtcTimestamp::parse("2016-12-31T23:59:59.999999999Z").unwrap();
        let leap = UtcTimestamp::parse("2016-12-31T23:59:60.100Z").unwrap();
        let next = UtcTimestamp::parse("2017-01-01T00:00:00Z").unwrap();
        assert!(regular < leap && leap < next);
    }
}
