//! What the Home Assistant integration reads: the Pi's status and the car
//! values the daemon already has. Everything comes from the same cached
//! reads the web UI uses (the telemetry database, status files, the footage
//! drive); it sends nothing to the car. Where the car is isn't read at all.

use std::collections::HashMap;

use axum::Json;
use axum::extract::State;
use chrono::{DateTime, SecondsFormat, Utc};
use ring::digest::{SHA256, digest};
use serde_json::{Value, json};

use crate::router::AppState;

const KM_PER_MILE: f64 = 1.609_344;
const BAR_PER_PSI: f64 = 0.068_947_572_931_683_6;
const BYTES_PER_GB: f64 = 1e9;

/// Charging states as reported; `charging_state_slug` maps the daemon's names.
pub const CHARGING_STATES: &[&str] =
    &["disconnected", "no_power", "starting", "charging", "complete", "stopped", "calibrating"];
pub const ARCHIVE_STATES: &[&str] = &["idle", "archiving", "failed"];

/// Words no key or value of the status may contain.
#[cfg(test)]
pub(crate) const LOCATION_WORDS: &[&str] =
    &["latitude", "longitude", "location", "address", "gps", "coordinate", "geofence", "at_home", "place"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArchiveState {
    Idle,
    Archiving,
    Failed,
}

impl ArchiveState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Archiving => "archiving",
            Self::Failed => "failed",
        }
    }
}

/// What the daemon knows right now, in the units it stores. `None` is "no
/// value", never zero. There is no field for where the car is.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Snapshot {
    pub battery_percent: Option<f64>,
    /// The sampler's name for the charging state, e.g. `Charging`.
    pub charging_state: Option<String>,
    pub charge_limit_percent: Option<i64>,
    pub range_miles: Option<f64>,
    pub charger_power_kw: Option<f64>,
    pub inside_temp_c: Option<f64>,
    pub outside_temp_c: Option<f64>,
    pub sentry_mode: Option<bool>,
    pub charge_port_open: Option<bool>,
    /// The charging current the car is set to, and the most it allows.
    pub charging_amps: Option<i64>,
    pub max_charging_amps: Option<i64>,
    pub climate_on: Option<bool>,
    /// The driver's temperature setting.
    pub climate_target_c: Option<f64>,
    /// Front left, front right, rear left, rear right.
    pub tire_pressure_psi: [Option<f64>; 4],
    pub odometer_miles: Option<f64>,
    pub bluetooth_connected: Option<bool>,
    /// Unix time of the newest car sample.
    pub car_data_updated: Option<i64>,
    pub archive_state: Option<ArchiveState>,
    /// Unix time the last archive finished without error.
    pub last_archive: Option<i64>,
    pub storage_free_bytes: Option<u64>,
    pub storage_total_bytes: Option<u64>,
    pub snapshot_count: Option<u64>,
    pub update_available: Option<bool>,
    /// The newest release the last update check found.
    pub latest_version: Option<String>,
    /// The Pi's own readings, as the Dashboard's System, Network and Storage
    /// cards show them.
    pub cpu_temp_c: Option<f64>,
    pub fan_rpm: Option<i64>,
    pub supply_voltage: Option<f64>,
    pub uptime_secs: Option<i64>,
    pub storage_reserve_bytes: Option<u64>,
    /// `healthy`, `warn` or `fail`.
    pub storage_health: Option<String>,
    pub cleanup_state: Option<String>,
    /// The USB link to the car as the kernel names it, e.g. `configured`.
    pub usb_state: Option<String>,
    pub drives_active: Option<bool>,
    /// Seconds since the car last wrote to the dashcam drive.
    pub last_camera_write_secs: Option<i64>,
    pub wifi_signal_dbm: Option<i64>,
    pub wifi_rx_bps: Option<u64>,
    pub wifi_tx_bps: Option<u64>,
    pub wifi_ssid: Option<String>,
    pub wifi_ip: Option<String>,
}

/// The display units chosen in Settings. The status values are always
/// metric; this tells Home Assistant how the owner likes to see them, so it
/// can show the same units as the web UI. All false is metric.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Units {
    pub fahrenheit: bool,
    pub miles: bool,
    pub psi: bool,
}

impl Units {
    /// Reads the choice from sentryusb.conf by the web UI's own rules
    /// (web/src/lib/units.ts): temperature is Celsius unless it says `F`,
    /// and an unset distance or pressure unit follows the temperature.
    pub fn from_config(config: &HashMap<String, String>) -> Self {
        let chosen = |key: &str| config.get(key).map(|value| value.trim()).filter(|value| !value.is_empty());
        let fahrenheit = chosen("TEMPERATURE_UNIT") == Some("F");
        Self {
            fahrenheit,
            miles: chosen("DRIVE_MAP_UNIT").map_or(fahrenheit, |unit| unit != "km"),
            psi: chosen("PRESSURE_UNIT").map_or(fahrenheit, |unit| unit != "bar"),
        }
    }

    fn json(self) -> Value {
        json!({
            "temperature": if self.fahrenheit { "f" } else { "c" },
            "distance": if self.miles { "mi" } else { "km" },
            "pressure": if self.psi { "psi" } else { "bar" },
        })
    }
}

/// One read of the daemon: the Pi itself and, with Bluetooth telemetry on,
/// the car.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Reading {
    /// Whether Bluetooth telemetry is on.
    pub car: bool,
    /// The running version, e.g. `v2026.49.4`.
    pub version: String,
    pub units: Units,
    /// What Home Assistant may change on the car.
    pub controls: super::control::Controls,
    pub snapshot: Snapshot,
}

/// The sampler's charging state as one of `CHARGING_STATES`. `Unknown`, an
/// unread state and anything unrecognized have no value.
pub fn charging_state_slug(raw: &str) -> Option<&'static str> {
    Some(match raw.trim() {
        "Disconnected" => "disconnected",
        "NoPower" => "no_power",
        "Starting" => "starting",
        "Charging" => "charging",
        "Complete" => "complete",
        "Stopped" => "stopped",
        "Calibrating" => "calibrating",
        _ => return None,
    })
}

/// A short stable id for this Pi: the first ten hex digits of a SHA-256 over
/// `seed`. The seed (the Pi's pseudonymous device fingerprint, or its machine
/// id) can't be read back from it. Home Assistant keys its device on this id,
/// so the label hashed with the seed must never change; it is the one the
/// earlier MQTT publisher used.
pub fn device_id_from(seed: &str) -> String {
    let hash = digest(&SHA256, format!("sentryusb-mqtt-id:v1:{}", seed.trim()).as_bytes());
    hex::encode(&hash.as_ref()[..5])
}

/// This Pi's id: a short hash of its pseudonymous device fingerprint, or of
/// its machine id on a board without a serial. The host name stands in
/// off-Pi, where neither exists.
pub fn device_id() -> Option<String> {
    let fingerprint = crate::update::get_fingerprint();
    let seed = if fingerprint.is_empty() {
        std::fs::read_to_string("/etc/machine-id")
            .ok()
            .map(|text| text.trim().to_string())
            .filter(|text| !text.is_empty())
            .or_else(host_name)?
    } else {
        fingerprint.to_string()
    };
    Some(device_id_from(&seed))
}

pub fn host_name() -> Option<String> {
    let mut buffer = [0u8; 256];
    // SAFETY: the pointer and length describe `buffer`, which outlives the call.
    if unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) } != 0 {
        return None;
    }
    let length = buffer.iter().position(|byte| *byte == 0).unwrap_or(buffer.len());
    let name = String::from_utf8_lossy(&buffer[..length]).trim().to_string();
    (!name.is_empty()).then_some(name)
}

/// Reads the daemon's cached values. Nothing here talks to the car.
pub async fn collect(state: AppState) -> Reading {
    let (car, pi, units, controls) = tokio::task::spawn_blocking(|| {
        let (units, controls) = sentryusb_config::parse_file(sentryusb_config::find_config_path())
            .map(|(active, _)| (Units::from_config(&active), super::control::Controls::from_config(&active)))
            .unwrap_or_default();
        (crate::ble::is_ble_enabled(), PiValues::read(), units, controls)
    })
    .await
    .unwrap_or_default();
    let mut snapshot = Snapshot::default();
    if car {
        let sample = crate::ble::latest_car_sample(&state).await.unwrap_or(Value::Null);
        let (_, Json(charge)) = crate::charging::current_charging(State(state.clone())).await;
        let (_, Json(bluetooth)) = crate::ble::ble_connected(State(state.clone())).await;
        fill_car(&mut snapshot, &sample, &charge, &bluetooth);
    }
    let (_, Json(status)) = crate::status::get_status(State(state)).await;
    fill_pi(&mut snapshot, &status);
    let version = pi.version.clone();
    pi.fill(&mut snapshot);
    Reading { car, version, units, controls, snapshot }
}

/// Copies the Pi's own readings out of `/api/status`, the response behind
/// the Dashboard's System, Network and Storage cards. A reading the board
/// does not have (no fan, no supply sensor, Wi-Fi down) has no value.
fn fill_pi(snapshot: &mut Snapshot, status: &Value) {
    // The status mixes numbers and numbers written as text.
    let number = |value: &Value| value.as_f64().or_else(|| value.as_str()?.trim().parse().ok()).filter(|v| v.is_finite());
    let text = |value: &Value| value.as_str().map(str::trim).filter(|v| !v.is_empty() && *v != "unknown").map(str::to_owned);
    // Thousandths of a degree, as the kernel reports it.
    snapshot.cpu_temp_c = number(&status["cpu_temp"]).filter(|v| *v > 0.0).map(|v| v / 1000.0);
    snapshot.fan_rpm = number(&status["fan_speed"]).filter(|v| *v >= 0.0).map(|v| v as i64);
    snapshot.supply_voltage = number(&status["supply_voltage"]).filter(|v| *v > 0.0);
    snapshot.uptime_secs = number(&status["uptime"]).filter(|v| *v >= 0.0).map(|v| v as i64);
    let health = &status["storage_health"];
    if health["total_bytes"].as_u64().is_some_and(|total| total > 0) {
        snapshot.storage_reserve_bytes = health["reserve_bytes"].as_u64();
        snapshot.storage_health = text(&health["state"]);
        snapshot.cleanup_state = text(&health["cleanup_state"]);
    }
    snapshot.usb_state = text(&status["udc_state"]);
    snapshot.drives_active = status["drives_active"].as_str().map(|v| v == "yes");
    snapshot.last_camera_write_secs = status["cam_last_write_secs"].as_i64().filter(|v| *v >= 0);
    // Wi-Fi values only while it is connected.
    if let Some(ssid) = text(&status["wifi_ssid"]) {
        snapshot.wifi_ssid = Some(ssid);
        snapshot.wifi_ip = text(&status["wifi_ip"]);
        snapshot.wifi_signal_dbm = status["wifi_signal_dbm"].as_i64();
        if status["wifi_rate_state"] == "live" {
            snapshot.wifi_rx_bps = status["wifi_rx_bps"].as_u64();
            snapshot.wifi_tx_bps = status["wifi_tx_bps"].as_u64();
        }
    }
}

/// Copies the car values out of the responses the dashboard reads:
/// `/api/system/ble-latest-sample`, `/api/charging/current` and
/// `/api/system/ble-connected`. Only the fields named here are read.
fn fill_car(snapshot: &mut Snapshot, sample: &Value, charge: &Value, bluetooth: &Value) {
    let number = |value: &Value| value.as_f64();
    snapshot.battery_percent = number(&sample["battery_pct"]);
    snapshot.charging_state = sample["charging_state"].as_str().map(str::to_owned);
    snapshot.inside_temp_c = number(&sample["interior_temp_c"]);
    snapshot.outside_temp_c = number(&sample["exterior_temp_c"]);
    snapshot.sentry_mode = match sample["sentry_mode"].as_str().map(str::trim) {
        Some("On") => Some(true),
        Some("Off") => Some(false),
        _ => None,
    };
    snapshot.climate_on = sample["hvac_on"].as_bool();
    snapshot.climate_target_c = number(&sample["driver_temp_setting_c"]);
    snapshot.tire_pressure_psi =
        ["tire_fl_psi", "tire_fr_psi", "tire_rl_psi", "tire_rr_psi"].map(|field| number(&sample[field]));
    snapshot.odometer_miles = number(&sample["odometer_mi"]);
    snapshot.car_data_updated = sample["ts"].as_i64();

    // `/api/charging/current` names its fields in camelCase, unlike the sample.
    snapshot.charge_limit_percent = charge["limitSoc"].as_i64();
    snapshot.range_miles = number(&charge["rangeMi"]);
    snapshot.charger_power_kw = number(&charge["powerKw"]);
    snapshot.charge_port_open = charge["chargePortOpen"].as_bool();
    snapshot.charging_amps = charge["chargingAmps"].as_i64();
    snapshot.max_charging_amps = charge["maxChargingAmps"].as_i64();

    // Up while authenticated replies from the car are arriving; off when it
    // is asleep, out of range, paused for an archive, or needs pairing again.
    snapshot.bluetooth_connected = (bluetooth["configured"] == true)
        .then(|| matches!(bluetooth["health"]["code"].as_str(), Some("connected" | "delayed")));
}

/// What the Pi knows about itself, read from files on the blocking pool.
#[derive(Default)]
struct PiValues {
    version: String,
    archiving: bool,
    archive: crate::notification_center::ArchiveResults,
    storage: Option<(u64, u64)>,
    snapshots: Option<u64>,
    update: crate::update::CachedUpdate,
}

impl PiValues {
    fn read() -> Self {
        let health = crate::status::managed_storage_health();
        // No size means the footage drive isn't mounted: nothing to report.
        let mounted = health.total_bytes > 0;
        Self {
            version: crate::update::read_current_version(),
            archiving: crate::drives_handler::is_archiving(),
            archive: crate::notification_center::archive_results(),
            storage: mounted.then_some((health.free_bytes, health.total_bytes)),
            snapshots: mounted.then(|| crate::status::snapshot_count() as u64),
            update: crate::update::cached_update(),
        }
    }

    fn fill(self, snapshot: &mut Snapshot) {
        snapshot.archive_state = Some(archive_state(self.archiving, self.archive));
        snapshot.last_archive = self.archive.last_complete;
        snapshot.storage_free_bytes = self.storage.map(|(free, _)| free);
        snapshot.storage_total_bytes = self.storage.map(|(_, total)| total);
        snapshot.snapshot_count = self.snapshots;
        snapshot.update_available = self.update.available;
        snapshot.latest_version = self.update.latest_version;
    }
}

/// Archiving while the archive loop reports it; failed when the newest
/// recorded result is an error; idle otherwise.
fn archive_state(archiving: bool, results: crate::notification_center::ArchiveResults) -> ArchiveState {
    if archiving {
        ArchiveState::Archiving
    } else if results.last_error.is_some_and(|error| results.last_complete.is_none_or(|ok| error > ok)) {
        ArchiveState::Failed
    } else {
        ArchiveState::Idle
    }
}

fn rounded(value: Option<f64>, decimals: i32) -> Value {
    let Some(value) = value.filter(|v| v.is_finite()) else {
        return Value::Null;
    };
    let scale = 10f64.powi(decimals);
    let value = (value * scale).round() / scale;
    if decimals == 0 { Value::from(value as i64) } else { Value::from(value) }
}

/// An RFC 3339 time in UTC, to the second: `2026-12-05T10:10:00Z`.
fn timestamp(unix: Option<i64>) -> Value {
    unix.filter(|ts| *ts > 0)
        .and_then(|ts| DateTime::<Utc>::from_timestamp(ts, 0))
        .map_or(Value::Null, |time| time.to_rfc3339_opts(SecondsFormat::Secs, true).into())
}

fn text(value: Option<&str>) -> Value {
    value.map(str::trim).filter(|v| !v.is_empty()).map_or(Value::Null, Value::from)
}

/// The answer of `GET /api/integration/v1/status`, in metric units. A value
/// the daemon doesn't have is `null`, never zero.
pub fn status_json(id: &str, reading: &Reading, now: DateTime<Utc>) -> Value {
    let snapshot = &reading.snapshot;
    let [front_left, front_right, rear_left, rear_right] = snapshot.tire_pressure_psi;
    let bar = |psi: Option<f64>| rounded(psi.map(|v| v * BAR_PER_PSI), 2);
    let storage = snapshot
        .storage_free_bytes
        .zip(snapshot.storage_total_bytes)
        .filter(|(free, total)| *total > 0 && free <= total);
    json!({
        "id": id,
        "version": text(Some(&reading.version)),
        "updated_at": now.to_rfc3339_opts(SecondsFormat::Secs, true),
        "units": reading.units.json(),
        "controls": reading.controls.json(),
        "car": {
            "enabled": reading.car,
            "battery_level": rounded(snapshot.battery_percent, 0),
            "charge_limit": snapshot.charge_limit_percent,
            "charging_state": snapshot.charging_state.as_deref().and_then(charging_state_slug),
            "range_km": rounded(snapshot.range_miles.map(|v| v * KM_PER_MILE), 1),
            "charger_power_kw": rounded(snapshot.charger_power_kw, 1),
            "inside_temp_c": rounded(snapshot.inside_temp_c, 1),
            "outside_temp_c": rounded(snapshot.outside_temp_c, 1),
            "sentry_mode": snapshot.sentry_mode,
            "charge_port_open": snapshot.charge_port_open,
            "charging_amps": snapshot.charging_amps,
            "max_charging_amps": snapshot.max_charging_amps,
            "climate_on": snapshot.climate_on,
            "climate_target_temp_c": rounded(snapshot.climate_target_c, 1),
            "tire_pressure_fl_bar": bar(front_left),
            "tire_pressure_fr_bar": bar(front_right),
            "tire_pressure_rl_bar": bar(rear_left),
            "tire_pressure_rr_bar": bar(rear_right),
            "odometer_km": rounded(snapshot.odometer_miles.map(|v| v * KM_PER_MILE), 1),
            "bluetooth_connected": snapshot.bluetooth_connected,
            "data_updated_at": timestamp(snapshot.car_data_updated),
        },
        "pi": {
            "archive_state": snapshot.archive_state.map(ArchiveState::as_str),
            "last_archive_at": timestamp(snapshot.last_archive),
            "storage_free_gb": rounded(storage.map(|(free, _)| free as f64 / BYTES_PER_GB), 1),
            "storage_used_percent":
                rounded(storage.map(|(free, total)| (total - free) as f64 * 100.0 / total as f64), 1),
            "storage_total_gb": rounded(storage.map(|(_, total)| total as f64 / BYTES_PER_GB), 1),
            "storage_reserve_gb": rounded(snapshot.storage_reserve_bytes.map(|v| v as f64 / BYTES_PER_GB), 1),
            "storage_health": text(snapshot.storage_health.as_deref()),
            "cleanup_state": text(snapshot.cleanup_state.as_deref()),
            "cpu_temp_c": rounded(snapshot.cpu_temp_c, 1),
            "fan_rpm": snapshot.fan_rpm,
            "supply_voltage_v": rounded(snapshot.supply_voltage, 3),
            "uptime_s": snapshot.uptime_secs,
            "usb_state": text(snapshot.usb_state.as_deref()),
            "drives_active": snapshot.drives_active,
            "last_camera_write_s": snapshot.last_camera_write_secs,
            "wifi_signal_dbm": snapshot.wifi_signal_dbm,
            "wifi_rx_mbps": rounded(snapshot.wifi_rx_bps.map(|v| v as f64 / 1e6), 2),
            "wifi_tx_mbps": rounded(snapshot.wifi_tx_bps.map(|v| v as f64 / 1e6), 2),
            "wifi_ssid": text(snapshot.wifi_ssid.as_deref()),
            "wifi_ip": text(snapshot.wifi_ip.as_deref()),
            "snapshot_count": snapshot.snapshot_count,
            "update_available": snapshot.update_available,
            "latest_version": text(snapshot.latest_version.as_deref()),
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notification_center::ArchiveResults;

    fn now() -> DateTime<Utc> {
        DateTime::<Utc>::from_timestamp(1_796_465_460, 0).unwrap()
    }

    fn full() -> Reading {
        Reading {
            car: true,
            version: "v2026.49.4".into(),
            units: Units { fahrenheit: false, miles: true, psi: true },
            controls: crate::integration::control::Controls { charging: true, climate: false, sentry: false },
            snapshot: Snapshot {
                sentry_mode: Some(true),
                charge_port_open: Some(true),
                charging_amps: Some(16),
                max_charging_amps: Some(32),
                climate_on: Some(false),
                climate_target_c: Some(21.04),
                battery_percent: Some(71.96),
                charging_state: Some("Charging".into()),
                charge_limit_percent: Some(80),
                range_miles: Some(200.0),
                charger_power_kw: Some(11.0),
                inside_temp_c: Some(21.44),
                outside_temp_c: Some(-3.0),
                tire_pressure_psi: [Some(42.0), Some(41.5), Some(40.0), None],
                odometer_miles: Some(12_345.6),
                bluetooth_connected: Some(true),
                car_data_updated: Some(1_796_465_400),
                archive_state: Some(ArchiveState::Archiving),
                last_archive: Some(1_796_400_000),
                storage_free_bytes: Some(120_000_000_000),
                storage_total_bytes: Some(480_000_000_000),
                snapshot_count: Some(37),
                update_available: Some(false),
                latest_version: Some("v2026.49.4".into()),
                cpu_temp_c: Some(49.04),
                fan_rpm: Some(2831),
                supply_voltage: Some(4.9351),
                uptime_secs: Some(280_500),
                storage_reserve_bytes: Some(60_000_000_000),
                storage_health: Some("healthy".into()),
                cleanup_state: Some("healthy".into()),
                usb_state: Some("configured".into()),
                drives_active: Some(true),
                last_camera_write_secs: Some(17),
                wifi_signal_dbm: Some(-38),
                wifi_rx_bps: Some(20_000),
                wifi_tx_bps: Some(1_234_567),
                wifi_ssid: Some("Home".into()),
                wifi_ip: Some("192.0.2.10".into()),
            },
        }
    }

    fn dashboard_responses() -> (Value, Value, Value) {
        (
            json!({
                "ts": 1_796_465_400, "seconds_ago": 12, "battery_pct": 71.0,
                "interior_temp_c": 21.5, "exterior_temp_c": 4.0, "hvac_on": false,
                "tire_fl_psi": 42.0, "tire_fr_psi": 41.5, "tire_rl_psi": 40.0, "tire_rr_psi": null,
                "odometer_mi": 12345.6, "location_name": "Home", "at_home": true,
                "sentry_mode": "On", "charging_state": "Charging", "shift_state": null,
            }),
            json!({ "charging": true, "soc": 71.0, "limitSoc": 80, "powerKw": 11, "rangeMi": 200.0 }),
            json!({ "configured": true, "health": { "severity": "green", "code": "connected" } }),
        )
    }

    /// Every key of the status, nested ones as `car.battery_level`.
    fn keys(status: &Value) -> Vec<String> {
        let mut found = Vec::new();
        for (key, value) in status.as_object().unwrap() {
            match value.as_object() {
                Some(inner) => found.extend(inner.keys().map(|k| format!("{key}.{k}"))),
                None => found.push(key.clone()),
            }
        }
        found.sort_unstable();
        found
    }

    #[test]
    fn device_id_is_short_stable_and_not_the_seed() {
        let seed = "9f8e7d6c5b4a39281706f5e4d3c2b1a0";
        let id = device_id_from(seed);
        assert_eq!(id, device_id_from(seed));
        assert_eq!(id, device_id_from(&format!("  {seed}\n")));
        assert_eq!(id.len(), 10);
        assert!(id.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert!(!seed.contains(&id), "the id must not be a slice of the seed");
        assert_ne!(id, device_id_from("10000000abcdef01"));
        // Pinned: Home Assistant keys its device on this id.
        assert_eq!(device_id_from("10000000abcdef01"), "e67c0589bb");
    }

    #[test]
    fn the_pis_own_readings_come_from_the_dashboard_status() {
        let mut snapshot = Snapshot::default();
        fill_pi(&mut snapshot, &json!({
            "cpu_temp": "58400", "fan_speed": "4367", "supply_voltage": 4.9902, "uptime": "6900.17",
            "udc_state": "configured", "drives_active": "yes", "cam_last_write_secs": 3,
            "storage_health": { "state": "healthy", "cleanup_state": "healthy", "reserve_bytes": 40_810_684_291u64, "total_bytes": 992_417_779_712u64 },
            "wifi_ssid": "Home", "wifi_ip": "192.0.2.10", "wifi_signal_dbm": -62,
            "wifi_rate_state": "live", "wifi_rx_bps": 834_211, "wifi_tx_bps": 199_513_661,
        }));
        assert_eq!(snapshot.cpu_temp_c, Some(58.4));
        assert_eq!((snapshot.fan_rpm, snapshot.uptime_secs), (Some(4367), Some(6900)));
        assert_eq!(snapshot.supply_voltage, Some(4.9902));
        assert_eq!(snapshot.usb_state.as_deref(), Some("configured"));
        assert_eq!((snapshot.drives_active, snapshot.last_camera_write_secs), (Some(true), Some(3)));
        assert_eq!(snapshot.storage_health.as_deref(), Some("healthy"));
        assert_eq!(snapshot.storage_reserve_bytes, Some(40_810_684_291));
        assert_eq!((snapshot.wifi_signal_dbm, snapshot.wifi_rx_bps, snapshot.wifi_tx_bps), (Some(-62), Some(834_211), Some(199_513_661)));

        // A board without a fan or supply sensor, Wi-Fi down, drive unmounted:
        // no value, never zero.
        let mut bare = Snapshot::default();
        fill_pi(&mut bare, &json!({
            "cpu_temp": "", "fan_speed": "", "uptime": "12.5", "udc_state": "", "drives_active": "no", "cam_last_write_secs": -1,
            "storage_health": { "state": "unknown", "cleanup_state": "unknown", "reserve_bytes": 0, "total_bytes": 0 },
            "wifi_ssid": "", "wifi_ip": "", "wifi_rate_state": "disconnected", "wifi_rx_bps": 0, "wifi_tx_bps": 0,
        }));
        assert_eq!(bare, Snapshot { uptime_secs: Some(12), drives_active: Some(false), ..Snapshot::default() });

        // Connected, but the rate sampler has nothing fresh: no stale rates.
        let mut stale = Snapshot::default();
        fill_pi(&mut stale, &json!({ "wifi_ssid": "Home", "wifi_rate_state": "stale", "wifi_rx_bps": 5, "wifi_tx_bps": 5 }));
        assert_eq!((stale.wifi_ssid.as_deref(), stale.wifi_rx_bps, stale.wifi_tx_bps), (Some("Home"), None, None));
    }

    #[test]
    fn the_status_has_the_contract_shape_with_or_without_values() {
        let expected = [
            "car.battery_level", "car.bluetooth_connected", "car.charge_limit", "car.charge_port_open",
            "car.charger_power_kw", "car.charging_amps",
            "car.charging_state", "car.climate_on", "car.climate_target_temp_c",
            "car.data_updated_at", "car.enabled", "car.inside_temp_c", "car.max_charging_amps",
            "car.odometer_km", "car.outside_temp_c", "car.range_km", "car.sentry_mode", "car.tire_pressure_fl_bar",
            "car.tire_pressure_fr_bar", "car.tire_pressure_rl_bar", "car.tire_pressure_rr_bar",
            "controls.charging", "controls.climate", "controls.sentry",
            "id",
            "pi.archive_state", "pi.cleanup_state", "pi.cpu_temp_c", "pi.drives_active", "pi.fan_rpm",
            "pi.last_archive_at", "pi.last_camera_write_s", "pi.latest_version", "pi.snapshot_count",
            "pi.storage_free_gb", "pi.storage_health", "pi.storage_reserve_gb", "pi.storage_total_gb",
            "pi.storage_used_percent", "pi.supply_voltage_v", "pi.update_available", "pi.uptime_s",
            "pi.usb_state", "pi.wifi_ip", "pi.wifi_rx_mbps", "pi.wifi_signal_dbm", "pi.wifi_ssid",
            "pi.wifi_tx_mbps",
            "units.distance", "units.pressure", "units.temperature",
            "updated_at", "version",
        ];
        for reading in [Reading::default(), full()] {
            assert_eq!(keys(&status_json("0123456789", &reading, now())), expected);
        }
    }

    #[test]
    fn values_are_reported_in_metric() {
        assert_eq!(
            status_json("0123456789", &full(), now()),
            json!({
                "id": "0123456789",
                "version": "v2026.49.4",
                "updated_at": "2026-12-05T10:11:00Z",
                "units": { "temperature": "c", "distance": "mi", "pressure": "psi" },
                "controls": { "charging": true, "climate": false, "sentry": false },
                "car": {
                    "enabled": true,
                    "battery_level": 72,
                    "charge_limit": 80,
                    "charging_state": "charging",
                    "range_km": 321.9,
                    "charger_power_kw": 11.0,
                    "inside_temp_c": 21.4,
                    "outside_temp_c": -3.0,
                    "sentry_mode": true,
                    "charge_port_open": true,
                    "charging_amps": 16,
                    "max_charging_amps": 32,
                    "climate_on": false,
                    "climate_target_temp_c": 21.0,
                    "tire_pressure_fl_bar": 2.9,
                    "tire_pressure_fr_bar": 2.86,
                    "tire_pressure_rl_bar": 2.76,
                    "tire_pressure_rr_bar": null,
                    "odometer_km": 19868.3,
                    "bluetooth_connected": true,
                    "data_updated_at": "2026-12-05T10:10:00Z",
                },
                "pi": {
                    "archive_state": "archiving",
                    "last_archive_at": "2026-12-04T16:00:00Z",
                    "storage_free_gb": 120.0,
                    "storage_used_percent": 75.0,
                    "storage_total_gb": 480.0,
                    "storage_reserve_gb": 60.0,
                    "storage_health": "healthy",
                    "cleanup_state": "healthy",
                    "cpu_temp_c": 49.0,
                    "fan_rpm": 2831,
                    "supply_voltage_v": 4.935,
                    "uptime_s": 280_500,
                    "usb_state": "configured",
                    "drives_active": true,
                    "last_camera_write_s": 17,
                    "wifi_signal_dbm": -38,
                    "wifi_rx_mbps": 0.02,
                    "wifi_tx_mbps": 1.23,
                    "wifi_ssid": "Home",
                    "wifi_ip": "192.0.2.10",
                    "snapshot_count": 37,
                    "update_available": false,
                    "latest_version": "v2026.49.4",
                },
            })
        );
    }

    #[test]
    fn units_follow_the_web_ui_rules() {
        let config = |pairs: &[(&str, &str)]| -> HashMap<String, String> {
            pairs.iter().map(|(key, value)| (key.to_string(), value.to_string())).collect()
        };
        // Nothing chosen: metric.
        assert_eq!(Units::from_config(&config(&[])), Units::default());
        // Fahrenheit alone brings miles and psi with it.
        assert_eq!(
            Units::from_config(&config(&[("TEMPERATURE_UNIT", "F")])),
            Units { fahrenheit: true, miles: true, psi: true }
        );
        // Each one can be chosen on its own.
        assert_eq!(
            Units::from_config(&config(&[("TEMPERATURE_UNIT", "C"), ("DRIVE_MAP_UNIT", "km"), ("PRESSURE_UNIT", "psi")])),
            Units { fahrenheit: false, miles: false, psi: true }
        );
        assert_eq!(
            Units::from_config(&config(&[("TEMPERATURE_UNIT", "F"), ("DRIVE_MAP_UNIT", "km"), ("PRESSURE_UNIT", "bar")])),
            Units { fahrenheit: true, miles: false, psi: false }
        );
        // The status always says which, and the values stay metric.
        let status = status_json("0123456789", &Reading::default(), now());
        assert_eq!(status["units"], json!({ "temperature": "c", "distance": "km", "pressure": "bar" }));
    }

    #[test]
    fn missing_values_are_null_not_zero() {
        let status = status_json("0123456789", &Reading::default(), now());
        assert_eq!(status["car"]["enabled"], false);
        assert!(status["version"].is_null());
        for group in ["car", "pi"] {
            for (key, value) in status[group].as_object().unwrap() {
                assert!(value.is_null() || key == "enabled", "{group}.{key} should be null, got {value}");
            }
        }
        // Zero is a real reading and stays zero.
        let zero = status_json(
            "0123456789",
            &Reading {
                snapshot: Snapshot {
                    battery_percent: Some(0.0),
                    charger_power_kw: Some(0.0),
                    outside_temp_c: Some(0.0),
                    snapshot_count: Some(0),
                    ..Snapshot::default()
                },
                ..Reading::default()
            },
            now(),
        );
        assert_eq!(zero["car"]["battery_level"], 0);
        assert_eq!(zero["car"]["charger_power_kw"], 0.0);
        assert_eq!(zero["car"]["outside_temp_c"], 0.0);
        assert_eq!(zero["pi"]["snapshot_count"], 0);
    }

    #[test]
    fn unusable_readings_are_null() {
        let status = status_json(
            "0123456789",
            &Reading {
                car: true,
                controls: Default::default(),
                version: "  ".into(),
                units: Units::default(),
                snapshot: Snapshot {
                    battery_percent: Some(f64::NAN),
                    charging_state: Some("unknown".into()),
                    car_data_updated: Some(0),
                    // An unmounted footage drive reports no size.
                    storage_free_bytes: Some(0),
                    storage_total_bytes: Some(0),
                    latest_version: Some(String::new()),
                    ..Snapshot::default()
                },
            },
            now(),
        );
        assert!(status["version"].is_null());
        for key in ["battery_level", "charging_state", "data_updated_at"] {
            assert!(status["car"][key].is_null(), "{key}");
        }
        for key in ["storage_free_gb", "storage_used_percent", "latest_version"] {
            assert!(status["pi"][key].is_null(), "{key}");
        }
    }

    #[test]
    fn charging_states_map_onto_the_fixed_set() {
        for (raw, slug) in [
            ("Disconnected", "disconnected"),
            ("NoPower", "no_power"),
            ("Starting", "starting"),
            ("Charging", "charging"),
            ("Complete", "complete"),
            ("Stopped", "stopped"),
            ("Calibrating", "calibrating"),
        ] {
            assert_eq!(charging_state_slug(raw), Some(slug));
            assert!(CHARGING_STATES.contains(&slug));
        }
        for raw in ["Unknown", "unknown", "", "absent"] {
            assert_eq!(charging_state_slug(raw), None);
        }
        for state in [ArchiveState::Idle, ArchiveState::Archiving, ArchiveState::Failed] {
            assert!(ARCHIVE_STATES.contains(&state.as_str()));
        }
    }

    #[test]
    fn the_status_has_no_location_like_keys_or_values() {
        let status = status_json("0123456789", &full(), now());
        let text = status.to_string().to_lowercase();
        for word in LOCATION_WORDS {
            assert!(!text.contains(word), "status mentions {word}");
        }
        // No key names the car or the board either.
        for key in keys(&status) {
            for part in key.split(['.', '_']) {
                assert!(!["vin", "serial", "fingerprint", "mac"].contains(&part), "status has the key {key}");
            }
        }
    }

    #[test]
    fn car_values_come_from_the_dashboard_responses() {
        let (sample, charge, bluetooth) = dashboard_responses();
        let mut snapshot = Snapshot::default();
        fill_car(&mut snapshot, &sample, &charge, &bluetooth);
        assert_eq!(snapshot.battery_percent, Some(71.0));
        assert_eq!(snapshot.charging_state.as_deref(), Some("Charging"));
        assert_eq!(snapshot.charge_limit_percent, Some(80));
        assert_eq!(snapshot.range_miles, Some(200.0));
        assert_eq!(snapshot.charger_power_kw, Some(11.0));
        assert_eq!(snapshot.inside_temp_c, Some(21.5));
        assert_eq!(snapshot.outside_temp_c, Some(4.0));
        assert_eq!(snapshot.tire_pressure_psi, [Some(42.0), Some(41.5), Some(40.0), None]);
        assert_eq!(snapshot.odometer_miles, Some(12345.6));
        assert_eq!(snapshot.car_data_updated, Some(1_796_465_400));
        assert_eq!(snapshot.bluetooth_connected, Some(true));
    }

    #[test]
    fn where_the_car_is_never_reaches_the_status() {
        let (mut sample, charge, bluetooth) = dashboard_responses();
        sample["latitude"] = json!(37.4219);
        sample["longitude"] = json!(-122.084);
        sample["location_name"] = json!("1600 Amphitheatre Parkway");
        let mut snapshot = Snapshot::default();
        fill_car(&mut snapshot, &sample, &charge, &bluetooth);
        let reading = Reading { car: true, version: "v2026.49.4".into(), units: Units::default(), controls: Default::default(), snapshot };
        let status = status_json("0123456789", &reading, now()).to_string();
        for private in ["37.4219", "122.084", "Amphitheatre", "Home", "at_home", "location"] {
            assert!(!status.contains(private), "{private} was reported");
        }
    }

    #[test]
    fn no_car_data_is_unknown_rather_than_zero() {
        let mut snapshot = Snapshot::default();
        fill_car(
            &mut snapshot,
            &json!({ "ts": null }),
            &json!({ "charging": false, "soc": null, "limitSoc": null, "powerKw": null, "rangeMi": null }),
            &json!({ "configured": false, "health": { "code": "idle" } }),
        );
        assert_eq!(snapshot, Snapshot::default());
    }

    #[test]
    fn the_bluetooth_link_is_up_only_while_the_car_answers() {
        for (code, up) in [
            ("connected", true),
            ("delayed", true),
            ("idle", false),
            ("reconnecting", false),
            ("paused_archiving", false),
            ("paused_keep_awake", false),
            ("repair_required", false),
        ] {
            let mut snapshot = Snapshot::default();
            fill_car(&mut snapshot, &Value::Null, &Value::Null, &json!({ "configured": true, "health": { "code": code } }));
            assert_eq!(snapshot.bluetooth_connected, Some(up), "{code}");
        }
    }

    #[test]
    fn archive_state_follows_the_loop_and_the_newest_recorded_result() {
        let results = |last_complete, last_error| ArchiveResults { last_complete, last_error };
        assert_eq!(archive_state(false, results(None, None)), ArchiveState::Idle);
        assert_eq!(archive_state(false, results(Some(200), Some(100))), ArchiveState::Idle);
        assert_eq!(archive_state(false, results(Some(100), Some(200))), ArchiveState::Failed);
        assert_eq!(archive_state(false, results(None, Some(200))), ArchiveState::Failed);
        assert_eq!(archive_state(true, results(Some(100), Some(200))), ArchiveState::Archiving);
    }
}
