//! Switches the Christmas and New Year themes on and off with the season.
//!
//! Each theme has its own switch in Settings > Display & Units, kept as a
//! preference: `holiday_theme` for Christmas (the switch's old name, so an
//! owner who turned it off keeps Christmas off) and `new_year_theme`. A theme
//! shows whenever its switch is on, so either can be shown at any time of
//! year. With no choice made yet, the web UI shows it in its season.
//!
//! This task moves the switches with the season, so Settings tells the truth:
//!
//! * Christmas: on from December 1, off from December 26.
//! * New Year: on from January 1, off from January 3.
//!
//! Each year's theme is its own: Christmas 2027 comes on by itself on
//! December 1 even if the owner turned Christmas 2026 off. Each move happens
//! once per season and is recorded by year (`on:2026`), so a theme the owner
//! turns off after it came on stays off for the rest of that season. The
//! first season this runs, a switch the owner had already turned off is left
//! off for that season.
//!
//! Every move waits for a clock checked against a time server since this
//! start. Many boards have no battery clock, and a Pi that starts with the
//! wrong date would otherwise end Christmas early or start New Year on the
//! wrong day.

use std::path::Path;
use std::time::Duration;

use chrono::{Datelike, Local, NaiveDate};
use tracing::{info, warn};

use crate::preferences::edit_prefs;

/// Written by archiveloop each time a time server sets the clock. It is in
/// /run, so it only exists once the clock has been checked since this start.
const TIME_CHECKED_STAMP: &str = "/run/sentryusb_time_checked";
/// Written by systemd-timesyncd once it has synchronized, where it runs.
const TIMESYNCD_STAMP: &str = "/run/systemd/timesync/synchronized";
const CHECK_EVERY: Duration = Duration::from_secs(5 * 60);

/// A seasonal theme and its switch.
pub struct Theme {
    /// The preference behind the switch.
    pub pref: &'static str,
    /// What this task last did to the switch: `on:<season>`, `off:<season>`,
    /// or `kept:<season>` when it found the switch already off at the end.
    pub record: &'static str,
    /// The season a date belongs to, and whether the date is inside it.
    pub season: fn(NaiveDate) -> (i32, bool),
}

/// The year of the December the date follows, and whether it is December 1 to 25.
fn christmas_season(d: NaiveDate) -> (i32, bool) {
    if d.month() == 12 {
        (d.year(), d.day() <= 25)
    } else {
        (d.year() - 1, false)
    }
}

/// The year of the January the date follows, and whether it is January 1 or 2.
fn new_year_season(d: NaiveDate) -> (i32, bool) {
    (d.year(), d.month() == 1 && d.day() <= 2)
}

pub const CHRISTMAS: Theme = Theme { pref: "holiday_theme", record: "christmas_theme_schedule", season: christmas_season };
pub const NEW_YEAR: Theme = Theme { pref: "new_year_theme", record: "new_year_theme_schedule", season: new_year_season };

/// A switch's state: `None` while no choice has been made.
fn switch_state(value: Option<&serde_json::Value>) -> Option<bool> {
    match value? {
        serde_json::Value::Null => None,
        serde_json::Value::Bool(b) => Some(*b),
        serde_json::Value::String(s) => Some(s != "disabled" && s != "false"),
        _ => Some(true),
    }
}

/// A change to one theme's switch, and the record to keep.
#[derive(Debug, PartialEq, Eq)]
pub struct Step {
    /// The new value of the switch, if it changes.
    pub set: Option<bool>,
    pub record: String,
}

/// What to do with a theme on `today`, given its switch and record.
pub fn step_for(theme: &Theme, today: NaiveDate, state: Option<bool>, record: Option<&str>) -> Option<Step> {
    let (season, inside) = (theme.season)(today);
    let done = |what: &str| record == Some(format!("{what}:{season}").as_str());
    if inside {
        if done("on") || done("off") || done("kept") {
            return None;
        }
        // Turned off before this ever ran: the owner's choice for this season.
        if record.is_none() && state == Some(false) {
            return Some(Step { set: None, record: format!("kept:{season}") });
        }
        return Some(Step { set: (state != Some(true)).then_some(true), record: format!("on:{season}") });
    }
    // After the season: off once, unless it was never switched on this season.
    let started = done("on") || (state == Some(true) && !done("off") && !done("kept"));
    if !started || done("off") || done("kept") {
        return None;
    }
    Some(match state {
        Some(false) => Step { set: None, record: format!("kept:{season}") },
        _ => Step { set: Some(false), record: format!("off:{season}") },
    })
}

/// Whether the clock has been checked against a time server since this start.
fn clock_checked() -> bool {
    Path::new(TIME_CHECKED_STAMP).exists() || Path::new(TIMESYNCD_STAMP).exists()
}

fn apply(store: &sentryusb_drives::DriveStore, today: NaiveDate) -> anyhow::Result<Vec<String>> {
    let mut done = Vec::new();
    edit_prefs(store, |prefs| {
        let mut changed = false;
        for theme in [&CHRISTMAS, &NEW_YEAR] {
            let record = prefs.get(theme.record).and_then(|v| v.as_str()).map(str::to_owned);
            let state = switch_state(prefs.get(theme.pref));
            if let Some(step) = step_for(theme, today, state, record.as_deref()) {
                if let Some(on) = step.set {
                    prefs.insert(theme.pref.into(), if on { "enabled" } else { "disabled" }.into());
                }
                done.push(format!("{} {}", theme.pref, step.record));
                prefs.insert(theme.record.into(), step.record.into());
                changed = true;
            }
        }
        Ok(changed)
    })?;
    Ok(done)
}

/// Checks every few minutes, so a change lands soon after midnight.
pub fn spawn(store: std::sync::Arc<sentryusb_drives::DriveStore>) {
    tokio::spawn(async move {
        loop {
            if clock_checked() {
                let today = Local::now().date_naive();
                let store = store.clone();
                match tokio::task::spawn_blocking(move || apply(&store, today)).await {
                    Ok(Ok(done)) => for d in done { info!("[holiday] {d} on {today}") },
                    Ok(Err(e)) => warn!("[holiday] preference not saved: {e}"),
                    Err(e) => warn!("[holiday] check failed: {e}"),
                }
            }
            tokio::time::sleep(CHECK_EVERY).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn day(y: i32, m: u32, d: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, d).unwrap()
    }
    fn on(record: &str) -> Option<Step> {
        Some(Step { set: Some(true), record: record.into() })
    }
    fn off(record: &str) -> Option<Step> {
        Some(Step { set: Some(false), record: record.into() })
    }

    #[test]
    fn christmas_comes_on_in_december_and_goes_off_on_the_26th() {
        assert_eq!(step_for(&CHRISTMAS, day(2026, 12, 1), None, None), on("on:2026"));
        assert_eq!(step_for(&CHRISTMAS, day(2026, 12, 10), Some(true), Some("on:2026")), None);
        assert_eq!(step_for(&CHRISTMAS, day(2026, 12, 26), Some(true), Some("on:2026")), off("off:2026"));
        assert_eq!(step_for(&CHRISTMAS, day(2026, 12, 30), Some(false), Some("off:2026")), None);
        // Next December it comes back, since this task turned it off.
        assert_eq!(step_for(&CHRISTMAS, day(2027, 12, 1), Some(false), Some("off:2026")), on("on:2027"));
    }

    #[test]
    fn turning_christmas_off_lasts_for_that_year_only() {
        // Turned off after it came on: left off for the rest of this season.
        assert_eq!(step_for(&CHRISTMAS, day(2026, 12, 20), Some(false), Some("on:2026")), None);
        assert_eq!(step_for(&CHRISTMAS, day(2026, 12, 26), Some(false), Some("on:2026")),
            Some(Step { set: None, record: "kept:2026".into() }));
        // Next year's Christmas is its own, and comes on.
        assert_eq!(step_for(&CHRISTMAS, day(2027, 12, 1), Some(false), Some("kept:2026")), on("on:2027"));
    }

    #[test]
    fn a_switch_turned_off_before_this_ran_stays_off_this_season() {
        assert_eq!(step_for(&CHRISTMAS, day(2026, 12, 19), Some(false), None),
            Some(Step { set: None, record: "kept:2026".into() }));
        assert_eq!(step_for(&CHRISTMAS, day(2026, 12, 20), Some(false), Some("kept:2026")), None);
        assert_eq!(step_for(&CHRISTMAS, day(2026, 12, 26), Some(false), Some("kept:2026")), None);
        assert_eq!(step_for(&CHRISTMAS, day(2027, 12, 1), Some(false), Some("kept:2026")), on("on:2027"));
    }

    #[test]
    fn christmas_turned_on_out_of_season_stays_until_the_next_26th() {
        // On in July after last season ended: nothing changes until December.
        assert_eq!(step_for(&CHRISTMAS, day(2027, 7, 4), Some(true), Some("off:2026")), None);
        assert_eq!(step_for(&CHRISTMAS, day(2027, 12, 1), Some(true), Some("off:2026")),
            Some(Step { set: None, record: "on:2027".into() }));
        assert_eq!(step_for(&CHRISTMAS, day(2027, 12, 26), Some(true), Some("on:2027")), off("off:2027"));
    }

    #[test]
    fn a_pi_offline_after_christmas_turns_it_off_when_it_is_back() {
        assert_eq!(step_for(&CHRISTMAS, day(2027, 3, 2), Some(true), Some("on:2026")), off("off:2026"));
    }

    #[test]
    fn new_year_runs_from_january_1_to_3() {
        assert_eq!(step_for(&NEW_YEAR, day(2026, 12, 31), None, None), None);
        assert_eq!(step_for(&NEW_YEAR, day(2027, 1, 1), None, None), on("on:2027"));
        assert_eq!(step_for(&NEW_YEAR, day(2027, 1, 2), Some(true), Some("on:2027")), None);
        assert_eq!(step_for(&NEW_YEAR, day(2027, 1, 3), Some(true), Some("on:2027")), off("off:2027"));
        assert_eq!(step_for(&NEW_YEAR, day(2028, 1, 1), Some(false), Some("off:2027")), on("on:2028"));
        // Turned off after it came on: stays off that year, back the next.
        assert_eq!(step_for(&NEW_YEAR, day(2027, 1, 1), Some(false), Some("on:2027")), None);
        assert_eq!(step_for(&NEW_YEAR, day(2027, 1, 3), Some(false), Some("on:2027")),
            Some(Step { set: None, record: "kept:2027".into() }));
        assert_eq!(step_for(&NEW_YEAR, day(2028, 1, 1), Some(false), Some("kept:2027")), on("on:2028"));
    }

    #[test]
    fn switches_read_like_the_web_ui() {
        assert_eq!(switch_state(None), None);
        assert_eq!(switch_state(Some(&serde_json::Value::Null)), None);
        assert_eq!(switch_state(Some(&"enabled".into())), Some(true));
        assert_eq!(switch_state(Some(&"disabled".into())), Some(false));
        assert_eq!(switch_state(Some(&false.into())), Some(false));
    }
}
