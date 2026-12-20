//! Cron expression parser and schedule type.
//!
//! The grammar and the next-fire search are implemented here, on `jiff`,
//! rather than borrowed from a cron crate: the expressions ream accepts are a
//! small, fixed set, and owning them keeps a dependency bump from changing
//! which day a weekly job runs on (see `day_of_week` below for the time that
//! nearly happened).
//!
//! # Grammar
//!
//! Exactly five whitespace-separated fields: minute (0-59), hour (0-23),
//! day-of-month (1-31), month (1-12) and day-of-week (0-6, 0 = Sunday). Each
//! field is a comma-separated list of items, and an item is one of:
//!
//! - `*` — every value of the field;
//! - `N` — one value;
//! - `N-M` — an inclusive range, `N <= M` (no wrap-around);
//! - a name (month `JAN`..`DEC` or `JANUARY`.., weekday `SUN`..`SAT`,
//!   `SUNDAY`.., `TUES`, `THURS`), case-insensitive, and a range of two names;
//! - any of the above except a lone name followed by `/S`: every S-th value of
//!   `*`, of the range, or from `N` to the end of the field. `S` runs from 1 to
//!   the field's maximum (7 for the day of week).
//!
//! `?` is a second spelling of `*` in the day-of-month and day-of-week fields
//! only. `L`, `W`, `#`, `@daily` and the like are not supported.
//!
//! A time fires when every field matches it: when both the day of month and
//! the day of week are restricted, a day has to satisfy both (`0 0 13 * 5`
//! is Friday the 13th, not every 13th and every Friday).
//!
//! # Timezone
//!
//! A schedule reads its fields in one time zone: UTC unless
//! [`Schedule::in_timezone`] names another. `next_after(instant)` takes and
//! returns a [`Timestamp`], and the scheduler always queries it with
//! `Timestamp::now()`. `"0 9 * * *"` in `Europe/Paris` fires at 09:00 Paris
//! time all year, whatever the offset.
//!
//! Daylight saving moves two kinds of wall-clock time, and each still fires
//! exactly once:
//!
//! - a time skipped when clocks go forward (02:30 in Paris on the last Sunday
//!   of March) fires as late as the gap is long, at 03:30, and fires keep
//!   their order in time: a real time just after the gap that comes before
//!   the shifted one fires first;
//! - a time repeated when clocks go back (02:30 on the last Sunday of October)
//!   fires on its first pass only. A task that fires every few minutes
//!   therefore pauses during the repeated hour.
//!
//! NAMED DEVIATION from the AdonisJS scheduler (node-cron), which matches the
//! wall clock second by second: there, a skipped time never fires and a
//! repeated one fires twice. A daily job set inside the change hour would lose
//! a day or run twice.

use jiff::civil::{self, Date};
use jiff::tz::{AmbiguousOffset, TimeZone};
use jiff::Timestamp;
use ream_napi_core::ReamError;

/// The first and last years the next-fire search looks at. A schedule with no
/// fire in that window — `0 0 30 2 *`, or a Feb 29 that has to be a Monday
/// after 2072 — has no next fire.
const FIRST_YEAR: i16 = 1970;
const LAST_YEAR: i16 = 2100;

const FIELDS_HINT: &str =
    "Standard cron format has 5 fields: minute hour day-of-month month day-of-week";
const RANGES_HINT: &str =
    "Check field ranges: minute 0-59, hour 0-23, dom 1-31, month 1-12, dow 0-6";

/// The set of values one field matches, as a bit mask indexed by value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FieldSet(u64);

impl FieldSet {
    fn contains(self, value: i8) -> bool {
        (0..64).contains(&value) && self.0 & (1 << value) != 0
    }

    /// The smallest value in the set that is `>= from`, if any.
    fn first_from(self, from: i8) -> Option<i8> {
        if !(0..64).contains(&from) {
            return None;
        }
        let rest = self.0 >> from;
        if rest == 0 {
            return None;
        }
        i8::try_from(rest.trailing_zeros())
            .ok()
            .map(|offset| from + offset)
    }
}

/// A pass over the hour clocks repeat when they go back.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Pass {
    First,
    Second,
}

/// A parsed cron schedule.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Schedule {
    minutes: FieldSet,
    hours: FieldSet,
    days_of_month: FieldSet,
    months: FieldSet,
    days_of_week: FieldSet,
    timezone: TimeZone,
}

impl Schedule {
    /// Read the fields in `timezone` instead of UTC.
    pub fn in_timezone(self, timezone: TimeZone) -> Self {
        Self { timezone, ..self }
    }

    /// Compute the next fire instant strictly after `instant`, or `None` when
    /// the schedule has no fire left before the end of [`LAST_YEAR`].
    pub fn next_after(&self, instant: Timestamp) -> Option<Timestamp> {
        let one_minute = jiff::SignedDuration::from_mins(1);
        // Read `instant` with the smaller of today's offset and yesterday's.
        // Just after clocks go forward, that is the wall clock from before
        // the gap, so a skipped time whose shifted fire is still ahead (02:30
        // firing at 03:30, asked at 03:10) is not jumped over. Candidates
        // already past are skipped by the loop below.
        let offset = self.timezone.to_offset(instant);
        let offset = instant
            .checked_sub(jiff::SignedDuration::from_hours(24))
            .map(|day_before| self.timezone.to_offset(day_before))
            .map_or(offset, |before| before.min(offset));
        let now = offset.to_datetime(instant);
        // Fires are whole minutes, so the first candidate is the minute after
        // the one `instant` falls in: a fire at exactly `instant` is not
        // strictly after it, and one later in the same minute does not exist.
        let mut start = now
            .date()
            .at(now.hour(), now.minute(), 0, 0)
            .checked_add(one_minute)
            .ok()?;
        loop {
            let fire = self.first_fire_from(start)?;
            if let Some(found) = self.fire_after(fire, instant) {
                return Some(self.earliest_across_gap(fire, found, instant));
            }
            start = fire.checked_add(one_minute).ok()?;
        }
    }

    /// The next fire after a task that was due at `fired` has been run at
    /// `now`: the first fire strictly after `now` that does not replay the
    /// repeated hour `fired` already ran.
    ///
    /// `next_after(now)` alone would hand back the second pass of a repeated
    /// minute (02:59 at 00:59Z, then again at 01:59Z when clocks go back), so
    /// a repeated time would run twice. Once `fired` is on the first pass of
    /// a repeated hour, the whole second pass of that hour is skipped, not
    /// only the minute `fired` ran: a cron with several fires in the hour
    /// (`*/10 2 * * *`) resumed late would otherwise replay a minute the first
    /// pass already covered. A task whose `fired` is not on a first pass (one
    /// first registered during the second pass) keeps its second pass.
    pub fn next_after_run(&self, fired: Timestamp, now: Timestamp) -> Option<Timestamp> {
        let mut next = self.next_after(now)?;
        if self.pass(fired) == Some(Pass::First) {
            // A repeated hour is far shorter than a day and never twice in
            // one, so a second pass within a day of `fired` is its own.
            let day = jiff::SignedDuration::from_hours(24);
            while self.pass(next) == Some(Pass::Second) && next.duration_since(fired).abs() < day {
                next = self.next_after(next)?;
            }
        }
        Some(next)
    }

    /// Which pass of a repeated hour `instant` falls on, or `None` outside
    /// one.
    fn pass(&self, instant: Timestamp) -> Option<Pass> {
        let at = self.timezone.to_datetime(instant);
        let ambiguous = self.timezone.to_ambiguous_timestamp(at);
        let AmbiguousOffset::Fold { .. } = ambiguous.offset() else {
            return None;
        };
        if ambiguous.earlier().ok()? == instant {
            Some(Pass::First)
        } else {
            Some(Pass::Second)
        }
    }

    /// The instant wall-clock `fire` fires at, if that is after `instant`.
    fn fire_after(&self, fire: civil::DateTime, instant: Timestamp) -> Option<Timestamp> {
        let at = self.timezone.to_ambiguous_timestamp(fire);
        // A skipped time moves forward by the gap; a repeated one takes its
        // first pass (see the module documentation).
        let first = at.compatible().ok()?;
        if first > instant {
            return Some(first);
        }
        // Only inside a repeated hour, on its second pass: the first pass of
        // this wall-clock time has gone by, the second has not.
        let second = at.later().ok()?;
        (second > instant).then_some(second)
    }

    /// The earliest fire after `instant`, given that `fire`, the first
    /// wall-clock match, fires at `found`.
    ///
    /// Wall-clock order is fire order except when `fire` is skipped by a
    /// gap: it then fires as late as the gap is long, and a later wall-clock
    /// time that exists just after the gap can come first. On Lord Howe
    /// Island clocks go from 02:00 to 02:30, so `15,30 2 * * *` fires 02:30
    /// before the shifted 02:15 (02:45). Only matches before `fire` plus the
    /// gap can beat `found`, so the search stops there.
    fn earliest_across_gap(
        &self,
        fire: civil::DateTime,
        found: Timestamp,
        instant: Timestamp,
    ) -> Timestamp {
        let AmbiguousOffset::Gap { before, after } =
            self.timezone.to_ambiguous_timestamp(fire).offset()
        else {
            return found;
        };
        let gap = jiff::SignedDuration::from_secs(i64::from(after.seconds() - before.seconds()));
        let Ok(horizon) = fire.checked_add(gap) else {
            return found;
        };
        let one_minute = jiff::SignedDuration::from_mins(1);
        let mut earliest = found;
        let mut next = fire.checked_add(one_minute).ok();
        while let Some(candidate) = next.and_then(|start| self.first_fire_from(start)) {
            if candidate >= horizon {
                break;
            }
            if let Some(at) = self.fire_after(candidate, instant) {
                earliest = earliest.min(at);
            }
            next = candidate.checked_add(one_minute).ok();
        }
        earliest
    }

    /// The first civil minute `>= start` every field matches.
    ///
    /// Walks from the largest unit down. Whenever a unit has to move forward,
    /// every smaller one restarts at its minimum; whenever one runs out, the
    /// next larger one moves forward by one and the walk starts over from it.
    fn first_fire_from(&self, start: civil::DateTime) -> Option<civil::DateTime> {
        let (mut year, mut month, mut day, mut hour, mut minute) = if start.year() < FIRST_YEAR {
            (FIRST_YEAR, 1, 1, 0, 0)
        } else {
            (
                start.year(),
                start.month(),
                start.day(),
                start.hour(),
                start.minute(),
            )
        };

        while year <= LAST_YEAR {
            let Some(m) = self.months.first_from(month) else {
                (year, month, day, hour, minute) = (year + 1, 1, 1, 0, 0);
                continue;
            };
            if m != month {
                (month, day, hour, minute) = (m, 1, 0, 0);
            }

            let Some(d) = self.first_day_from(year, month, day) else {
                (month, day, hour, minute) = (month + 1, 1, 0, 0);
                continue;
            };
            if d != day {
                (day, hour, minute) = (d, 0, 0);
            }

            let Some(h) = self.hours.first_from(hour) else {
                (day, hour, minute) = (day + 1, 0, 0);
                continue;
            };
            if h != hour {
                (hour, minute) = (h, 0);
            }

            let Some(min) = self.minutes.first_from(minute) else {
                (hour, minute) = (hour + 1, 0);
                continue;
            };
            return Date::new(year, month, day)
                .ok()
                .map(|date| date.at(hour, min, 0, 0));
        }
        None
    }

    /// The first day `>= from` of `year`-`month` that both day fields match.
    fn first_day_from(&self, year: i16, month: i8, from: i8) -> Option<i8> {
        let last = Date::new(year, month, 1).ok()?.days_in_month();
        (from..=last).find(|&day| {
            self.days_of_month.contains(day)
                && Date::new(year, month, day).is_ok_and(|date| {
                    self.days_of_week
                        .contains(date.weekday().to_sunday_zero_offset())
                })
        })
    }
}

/// How one of the five fields is read.
struct FieldSpec {
    name: &'static str,
    min: u8,
    max: u8,
    /// The largest step `/S` accepts. The field maximum, except for the day of
    /// week, which kept the 7 of the 1-7 numbering it used to be parsed in.
    max_step: u8,
    names: &'static [(&'static str, u8)],
    /// Whether `?` stands for `*` here.
    allows_any: bool,
}

const MINUTE: FieldSpec = FieldSpec {
    name: "minute",
    min: 0,
    max: 59,
    max_step: 59,
    names: &[],
    allows_any: false,
};

const HOUR: FieldSpec = FieldSpec {
    name: "hour",
    min: 0,
    max: 23,
    max_step: 23,
    names: &[],
    allows_any: false,
};

const DAY_OF_MONTH: FieldSpec = FieldSpec {
    name: "day-of-month",
    min: 1,
    max: 31,
    max_step: 31,
    names: &[],
    allows_any: true,
};

const MONTH: FieldSpec = FieldSpec {
    name: "month",
    min: 1,
    max: 12,
    max_step: 12,
    names: &[
        ("jan", 1),
        ("january", 1),
        ("feb", 2),
        ("february", 2),
        ("mar", 3),
        ("march", 3),
        ("apr", 4),
        ("april", 4),
        ("may", 5),
        ("jun", 6),
        ("june", 6),
        ("jul", 7),
        ("july", 7),
        ("aug", 8),
        ("august", 8),
        ("sep", 9),
        ("september", 9),
        ("oct", 10),
        ("october", 10),
        ("nov", 11),
        ("november", 11),
        ("dec", 12),
        ("december", 12),
    ],
    allows_any: false,
};

/// Numbered 0-6 with 0 = Sunday, as standard cron documents it. This is the
/// field whose convention differs between cron implementations — 0 or 1 for
/// Sunday, and whether 7 is a second Sunday — and the `cron` crate this parser
/// replaced renumbered it between two releases.
const DAY_OF_WEEK: FieldSpec = FieldSpec {
    name: "day-of-week",
    min: 0,
    max: 6,
    max_step: 7,
    names: &[
        ("sun", 0),
        ("sunday", 0),
        ("mon", 1),
        ("monday", 1),
        ("tue", 2),
        ("tues", 2),
        ("tuesday", 2),
        ("wed", 3),
        ("wednesday", 3),
        ("thu", 4),
        ("thurs", 4),
        ("thursday", 4),
        ("fri", 5),
        ("friday", 5),
        ("sat", 6),
        ("saturday", 6),
    ],
    allows_any: true,
};

/// Parse a standard 5-field cron expression.
///
/// Accepts exactly 5 fields: minute, hour, day-of-month, month, day-of-week
/// (see the module documentation for the grammar). Rejects the 6-field
/// (seconds) and 7-field (seconds + year) variants so all Ream scheduled
/// tasks have minute-level granularity (the ticker itself runs at 1 s but
/// expressions cannot fire more than once per minute).
pub fn parse_cron(expr: &str) -> Result<Schedule, ReamError> {
    let trimmed = expr.trim();
    if trimmed.is_empty() {
        return Err(
            ReamError::new("INVALID_CRON", "Cron expression is empty").with_hint(FIELDS_HINT)
        );
    }

    let fields: Vec<&str> = trimmed.split_whitespace().collect();
    let &[minute, hour, day_of_month, month, day_of_week] = fields.as_slice() else {
        return Err(ReamError::new(
            "INVALID_CRON",
            format!("Expected 5 fields, got {}", fields.len()),
        )
        .with_hint(FIELDS_HINT)
        .with_context("expression", trimmed));
    };

    let parse = |spec: &FieldSpec, field: &str| {
        parse_field(spec, field).map_err(|error| error.with_context("expression", trimmed))
    };
    Ok(Schedule {
        minutes: parse(&MINUTE, minute)?,
        hours: parse(&HOUR, hour)?,
        days_of_month: parse(&DAY_OF_MONTH, day_of_month)?,
        months: parse(&MONTH, month)?,
        days_of_week: parse(&DAY_OF_WEEK, day_of_week)?,
        timezone: TimeZone::UTC,
    })
}

/// Look up an IANA time zone (`Europe/Paris`, `America/New_York`, `UTC`).
///
/// The names come from the system's zoneinfo when it has one, so a host that
/// updates tzdata gets new rules without a rebuild, and from the copy bundled
/// in the binary otherwise (Windows, distroless and other images without
/// tzdata).
pub fn parse_timezone(name: &str) -> Result<TimeZone, ReamError> {
    jiff::tz::db().get(name).map_err(|_| {
        ReamError::new("INVALID_TIMEZONE", format!("Unknown time zone '{name}'"))
            .with_hint("Use an IANA time zone name, such as Europe/Paris or America/New_York")
            .with_context("timezone", name)
    })
}

fn parse_field(spec: &FieldSpec, field: &str) -> Result<FieldSet, ReamError> {
    let mut set = 0u64;
    for item in field.split(',') {
        for value in parse_item(spec, field, item)? {
            set |= 1 << value;
        }
    }
    Ok(FieldSet(set))
}

/// The values one list item stands for.
fn parse_item(
    spec: &FieldSpec,
    field: &str,
    item: &str,
) -> Result<std::iter::StepBy<std::ops::RangeInclusive<u8>>, ReamError> {
    let invalid = |message: String| {
        ReamError::new("INVALID_CRON", message)
            .with_hint(RANGES_HINT)
            .with_context("field", field)
    };

    let (base, step) = match item.split_once('/') {
        Some((base, step)) => {
            let step = parse_number(step)
                .filter(|step| (1..=u32::from(spec.max_step)).contains(step))
                .ok_or_else(|| {
                    invalid(format!(
                        "Invalid step '{step}' in the {} field: expected a number from 1 to {}",
                        spec.name, spec.max_step
                    ))
                })?;
            (base, Some(step))
        }
        None => (item, None),
    };

    let (first, last) = if base == "*" || (spec.allows_any && base == "?") {
        (spec.min, spec.max)
    } else if let Some((from, to)) = base.split_once('-') {
        // Two numbers or two names: `MON-5` is a typo more often than a range.
        if is_number(from) != is_number(to) {
            return Err(invalid(format!(
                "Invalid range '{base}' in the {} field: mix of a name and a number",
                spec.name
            )));
        }
        let from = parse_value(spec, field, from)?;
        let to = parse_value(spec, field, to)?;
        if from > to {
            return Err(invalid(format!(
                "Invalid range '{base}' in the {} field: the start is after the end",
                spec.name
            )));
        }
        (from, to)
    } else if is_number(base) {
        // A single number, and with a step it starts a run to the field's end.
        let from = parse_value(spec, field, base)?;
        (from, if step.is_some() { spec.max } else { from })
    } else {
        if step.is_some() {
            return Err(invalid(format!(
                "Invalid step on '{base}' in the {} field: a step applies to `*`, a range or a number",
                spec.name
            )));
        }
        let value = parse_value(spec, field, base)?;
        (value, value)
    };

    let step = usize::try_from(step.unwrap_or(1)).unwrap_or(usize::MAX);
    Ok((first..=last).step_by(step))
}

/// One number or name, checked against the field's range.
fn parse_value(spec: &FieldSpec, field: &str, token: &str) -> Result<u8, ReamError> {
    let invalid = |message: String| {
        ReamError::new("INVALID_CRON", message)
            .with_hint(RANGES_HINT)
            .with_context("field", field)
    };

    if !token.is_empty() && token.bytes().all(|b| b.is_ascii_alphabetic()) {
        let lower = token.to_ascii_lowercase();
        return spec
            .names
            .iter()
            .find(|(name, _)| *name == lower)
            .map(|&(_, value)| value)
            .ok_or_else(|| {
                invalid(if spec.names.is_empty() {
                    format!(
                        "The {} field does not accept names, got '{token}'",
                        spec.name
                    )
                } else {
                    format!("'{token}' is not a valid {} name", spec.name)
                })
            });
    }

    let Some(number) = parse_number(token) else {
        return Err(invalid(format!(
            "Invalid value '{token}' in the {} field",
            spec.name
        )));
    };
    match u8::try_from(number) {
        Ok(value) if (spec.min..=spec.max).contains(&value) => Ok(value),
        _ if spec.name == DAY_OF_WEEK.name => Err(invalid(format!(
            "Day-of-week must be 0-6 (0 = Sunday), got {number}"
        ))
        .with_hint("Use 0-6 or a name such as SUN; 7 is not a second spelling of Sunday here.")),
        _ => Err(invalid(format!(
            "The {} field must be {}-{}, got {number}",
            spec.name, spec.min, spec.max
        ))),
    }
}

/// Whether `token` is spelled as a number: ASCII digits only, no sign.
fn is_number(token: &str) -> bool {
    !token.is_empty() && token.bytes().all(|b| b.is_ascii_digit())
}

/// A number as [`is_number`] spells it, read as a `u32`.
fn parse_number(token: &str) -> Option<u32> {
    if !is_number(token) {
        return None;
    }
    token.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(rfc3339: &str) -> Timestamp {
        rfc3339.parse().expect("valid fixture instant")
    }

    fn day(ts: Timestamp) -> String {
        ts.strftime("%Y-%m-%d %A").to_string()
    }

    fn paris(expr: &str) -> Schedule {
        parse_cron(expr)
            .expect("should parse")
            .in_timezone(parse_timezone("Europe/Paris").expect("known zone"))
    }

    fn fires(schedule: &Schedule, after: &str, count: usize) -> Vec<String> {
        let mut instant = at(after);
        let mut out = Vec::new();
        for _ in 0..count {
            let Some(next) = schedule.next_after(instant) else {
                break;
            };
            out.push(next.to_string());
            instant = next;
        }
        out
    }

    #[test]
    fn a_timezone_keeps_the_wall_clock_time_across_daylight_saving() {
        let schedule = paris("0 9 * * *");
        // 09:00 Paris is 08:00 UTC in winter and 07:00 UTC in summer.
        assert_eq!(
            fires(&schedule, "2026-12-16T12:00:00Z", 1),
            ["2026-12-17T08:00:00Z"]
        );
        assert_eq!(
            fires(&schedule, "2026-07-01T12:00:00Z", 1),
            ["2026-07-02T07:00:00Z"]
        );
        assert_eq!(
            fires(&schedule, "2026-03-28T12:00:00Z", 2),
            ["2026-03-29T07:00:00Z", "2026-03-30T07:00:00Z"],
        );
    }

    #[test]
    fn a_time_skipped_by_daylight_saving_fires_once_after_the_gap() {
        // 2026-03-29: Paris goes from 02:00 CET to 03:00 CEST at 01:00 UTC.
        // 02:30 does not exist that day; it fires at 03:30 CEST.
        assert_eq!(
            fires(&paris("30 2 * * *"), "2026-03-28T23:00:00Z", 2),
            ["2026-03-29T01:30:00Z", "2026-03-30T00:30:00Z"],
        );
        assert_eq!(
            fires(&paris("*/15 * * * *"), "2026-03-29T00:40:00Z", 3),
            [
                "2026-03-29T00:45:00Z",
                "2026-03-29T01:00:00Z",
                "2026-03-29T01:15:00Z"
            ],
        );
        // Asked at 03:10 CEST, after the gap began but before the shifted
        // fire: it is still ahead.
        assert_eq!(
            fires(&paris("30 2 * * *"), "2026-03-29T01:10:00Z", 1),
            ["2026-03-29T01:30:00Z"],
        );
        // A day after the change, the offset is back to one value.
        assert_eq!(
            fires(&paris("30 2 * * *"), "2026-03-30T12:00:00Z", 1),
            ["2026-03-31T00:30:00Z"],
        );
    }

    #[test]
    fn a_shifted_time_does_not_hide_a_real_time_after_the_gap() {
        // 2026-10-04: Lord Howe goes from 02:00 +10:30 to 02:30 +11:00 at
        // 15:30 UTC the day before. 02:15 is skipped and fires 30 minutes
        // late, at 02:45 (15:45 UTC), after 02:30, which exists (15:30 UTC).
        let schedule = parse_cron("15,30 2 * * *")
            .expect("should parse")
            .in_timezone(parse_timezone("Australia/Lord_Howe").expect("known zone"));
        assert_eq!(
            fires(&schedule, "2026-10-03T15:20:00Z", 3),
            [
                "2026-10-03T15:30:00Z",
                "2026-10-03T15:45:00Z",
                "2026-10-04T15:15:00Z"
            ],
        );
    }

    #[test]
    fn a_time_repeated_by_daylight_saving_fires_once() {
        // 2026-10-25: Paris goes back from 03:00 CEST to 02:00 CET at 01:00
        // UTC, so 02:30 happens at 00:30 and at 01:30 UTC.
        assert_eq!(
            fires(&paris("30 2 * * *"), "2026-10-24T22:00:00Z", 2),
            ["2026-10-25T00:30:00Z", "2026-10-26T01:30:00Z"],
        );
        // Asked during the second pass, before 02:30 comes round again: the
        // first pass is in the past, so the second is next.
        assert_eq!(
            fires(&paris("30 2 * * *"), "2026-10-25T01:10:00Z", 1),
            ["2026-10-25T01:30:00Z"],
        );
    }

    #[test]
    fn an_unknown_timezone_is_refused() {
        let error = parse_timezone("Mars/Olympus_Mons").expect_err("unknown zone");
        assert_eq!(error.code, "INVALID_TIMEZONE");
        assert!(parse_timezone("").is_err());
        assert!(parse_timezone("UTC").is_ok());
    }

    #[test]
    fn parses_standard_five_field_expression() {
        let schedule = parse_cron("0 */5 * * *").expect("should parse");
        let base = at("2026-01-01T00:00:00Z");
        let next = schedule.next_after(base).expect("has next");
        assert!(next > base);
    }

    #[test]
    fn every_five_minutes_advances_by_five_minutes() {
        let schedule = parse_cron("*/5 * * * *").expect("should parse");
        let base = at("2026-01-01T00:00:00Z");
        let next = schedule.next_after(base).expect("has next");
        assert_eq!(next.duration_since(base).as_mins(), 5);
    }

    #[test]
    fn day_of_week_numbering_is_sunday_zero() {
        // The field whose convention differs between cron implementations —
        // 0 or 1 for Sunday, and whether 7 is accepted as Sunday too. Nothing
        // else here exercises it, so a change could renumber every weekly job
        // by a day and every other test would still pass.
        let sunday = parse_cron("0 0 * * 0").expect("0 parses as a weekday");
        let base = at("2026-03-02T00:00:00Z"); // a Monday
        let next = sunday.next_after(base).expect("has next");
        assert_eq!(day(next), "2026-03-08 Sunday", "0 must mean Sunday");

        let friday = parse_cron("30 13 * * 5").expect("5 parses as a weekday");
        let next = friday.next_after(base).expect("has next");
        assert_eq!(
            next.strftime("%Y-%m-%d %A %H:%M").to_string(),
            "2026-03-06 Friday 13:30",
            "5 must mean Friday, at the requested time"
        );
    }

    #[test]
    fn day_of_week_ranges_lists_and_names() {
        let base = at("2026-03-07T12:00:00Z"); // a Saturday

        let weekdays = parse_cron("0 9 * * 1-5").expect("range parses");
        assert_eq!(
            day(weekdays.next_after(base).expect("has next")),
            "2026-03-09 Monday",
            "1-5 must be Monday through Friday"
        );

        let weekend = parse_cron("0 9 * * 0,6").expect("list parses");
        assert_eq!(
            day(weekend.next_after(base).expect("has next")),
            "2026-03-08 Sunday",
            "0,6 must be the weekend, and Sunday is the next one from Saturday noon"
        );

        let named = parse_cron("0 9 * * WED").expect("name parses");
        assert_eq!(
            day(named.next_after(base).expect("has next")),
            "2026-03-11 Wednesday"
        );

        let err = parse_cron("0 9 * * 7").expect_err("7 is out of range");
        assert!(
            err.to_string().contains("0-6"),
            "the error should name the documented range, got: {err}"
        );
    }

    #[test]
    fn leap_year_feb_29_advances_to_next_leap_year() {
        let schedule = parse_cron("0 0 29 2 *").expect("should parse");
        let next = schedule
            .next_after(at("2025-01-01T00:00:00Z"))
            .expect("has next");
        assert_eq!(day(next), "2028-02-29 Tuesday");
    }

    #[test]
    fn daily_midnight_advances_24h_in_utc() {
        let schedule = parse_cron("0 0 * * *").expect("should parse");
        let base = at("2026-03-29T00:00:00Z");
        let next = schedule.next_after(base).expect("has next");
        assert_eq!(next.duration_since(base).as_hours(), 24);
    }

    #[test]
    fn impossible_date_never_fires() {
        let schedule = parse_cron("0 0 30 2 *").expect("Feb 30 parses");
        assert_eq!(schedule.next_after(at("2026-01-01T00:00:00Z")), None);
    }

    #[test]
    fn search_stops_after_the_last_year() {
        let schedule = parse_cron("* * * * *").expect("should parse");
        assert_eq!(
            schedule.next_after(at("2100-12-31T23:58:30Z")),
            Some(at("2100-12-31T23:59:00Z"))
        );
        assert_eq!(schedule.next_after(at("2100-12-31T23:59:00Z")), None);
        assert_eq!(schedule.next_after(Timestamp::MAX), None);
    }

    #[test]
    fn far_past_instant_starts_at_the_first_year() {
        let schedule = parse_cron("0 0 1 1 *").expect("should parse");
        assert_eq!(
            schedule.next_after(Timestamp::MIN),
            Some(at("1970-01-01T00:00:00Z"))
        );
    }

    #[test]
    fn a_separator_cannot_glue_two_fields_together() {
        // The `cron` crate this parser replaced let a list, range or step
        // separator at the start of a field attach to the field before it:
        // `,1 * * * *` was read as seconds `0,1` with every field shifted one
        // place left. A sign was let through on day-of-week numbers.
        for expr in [
            ",1 * * * *",
            "-1 * * * *",
            "/5 * * * *",
            "0 ,5 * * *",
            "0 0 * * +5",
            "+5 * * * *",
        ] {
            let err = parse_cron(expr).expect_err(expr);
            assert_eq!(err.code, "INVALID_CRON", "{expr}");
        }
    }

    #[test]
    fn errors_name_the_field_and_the_expression() {
        let err = parse_cron("0 24 * * *").expect_err("hour 24");
        assert!(err.message.contains("hour"), "{}", err.message);
        assert_eq!(
            err.context.get("expression").map(String::as_str),
            Some("0 24 * * *")
        );
        assert_eq!(err.context.get("field").map(String::as_str), Some("24"));

        let err = parse_cron("0 0 * * MON/2").expect_err("step on a name");
        assert!(err.message.contains("step"), "{}", err.message);
    }

    #[test]
    fn rejects_four_fields() {
        let err = parse_cron("0 */5 * *").expect_err("should reject");
        assert_eq!(err.code, "INVALID_CRON");
        assert!(err.message.contains("Expected 5"));
        assert!(err.hint.as_deref().unwrap_or("").contains("5 fields"));
    }

    #[test]
    fn rejects_six_fields() {
        let err = parse_cron("* * * * * *").expect_err("should reject");
        assert_eq!(err.code, "INVALID_CRON");
    }

    #[test]
    fn rejects_out_of_range_minute() {
        let err = parse_cron("99 * * * *").expect_err("should reject");
        assert_eq!(err.code, "INVALID_CRON");
    }

    #[test]
    fn rejects_garbage() {
        let err = parse_cron("not a cron").expect_err("should reject");
        assert_eq!(err.code, "INVALID_CRON");
    }

    #[test]
    fn rejects_empty_string() {
        let err = parse_cron("").expect_err("should reject");
        assert_eq!(err.code, "INVALID_CRON");
    }

    #[test]
    fn rejects_whitespace_only() {
        let err = parse_cron("    ").expect_err("should reject");
        assert_eq!(err.code, "INVALID_CRON");
    }
}
