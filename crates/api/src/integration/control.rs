//! Car controls for Home Assistant: `POST /api/integration/v1/command`.
//!
//! Body: `{"command": …, "value": …}`. The commands, by the permission
//! each needs:
//!
//! - charging (`HOME_ASSISTANT_CONTROL_CHARGING`): `set_charge_limit` (50 to
//!   100), `start_charging`, `stop_charging`, `set_charging_amps` (1 to the
//!   maximum the car reports), `open_charge_port`, `close_charge_port`.
//! - climate (`HOME_ASSISTANT_CONTROL_CLIMATE`): `climate_on`, `climate_off`,
//!   `set_climate_temperature` (15.0 to 28.0 °C).
//! - Sentry Mode (`HOME_ASSISTANT_CONTROL_SENTRY`): `sentry_on`, `sentry_off`.
//!
//! Every permission is off until the owner turns it on in Settings >
//! Integrations, and a command without its permission answers 403. Charging
//! and climate commands go through the same handlers, with the same checks,
//! as the buttons on the Dashboard; the car is woken first where they do so.
//! Sentry Mode and the charge port have no Dashboard button: they are sent
//! as they are, and once more after waking the car if that fails.

use std::collections::HashMap;

use axum::Json;
use axum::extract::State;
use axum::extract::rejection::JsonRejection;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use tracing::info;

use crate::router::AppState;

pub const COMMAND_PATH: &str = "/api/integration/v1/command";
pub const CHARGING_SETTING: &str = "HOME_ASSISTANT_CONTROL_CHARGING";
pub const CLIMATE_SETTING: &str = "HOME_ASSISTANT_CONTROL_CLIMATE";
pub const SENTRY_SETTING: &str = "HOME_ASSISTANT_CONTROL_SENTRY";

/// What Home Assistant may change on the car. Nothing, unless the owner
/// turned it on.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Controls {
    pub charging: bool,
    pub climate: bool,
    pub sentry: bool,
}

impl Controls {
    pub fn from_config(config: &HashMap<String, String>) -> Self {
        let on = |key: &str| {
            let value = config.get(key).map(|value| value.trim().to_ascii_lowercase());
            matches!(value.as_deref(), Some("true" | "yes" | "on" | "1"))
        };
        Self { charging: on(CHARGING_SETTING), climate: on(CLIMATE_SETTING), sentry: on(SENTRY_SETTING) }
    }

    /// The `controls` object of the status, so Home Assistant offers only
    /// what it may use.
    pub fn json(self) -> Value {
        json!({ "charging": self.charging, "climate": self.climate, "sentry": self.sentry })
    }
}

#[derive(Deserialize)]
pub struct CommandRequest {
    #[serde(default)]
    command: String,
    value: Option<f64>,
}

/// A command as the Dashboard's own handler takes it.
#[derive(Debug, PartialEq)]
enum Plan {
    Charging { action: &'static str, value: Option<i64> },
    Climate { action: &'static str, value: Option<f64> },
    /// A BLE verb with no Dashboard handler, under the charging permission.
    ChargePort { verb: &'static str },
    Sentry { verb: &'static str },
}

fn plan(request: &CommandRequest) -> Result<Plan, String> {
    Ok(match request.command.as_str() {
        "set_charge_limit" => {
            let value = request.value.ok_or("set_charge_limit needs a value from 50 to 100.")?;
            if value.fract() != 0.0 || !(50.0..=100.0).contains(&value) {
                return Err("The charge limit must be a whole number from 50 to 100.".into());
            }
            Plan::Charging { action: "setLimit", value: Some(value as i64) }
        }
        "set_charging_amps" => {
            let value = request.value.ok_or("set_charging_amps needs a value.")?;
            if value.fract() != 0.0 || !(1.0..=80.0).contains(&value) {
                return Err("The charging current must be a whole number of amps.".into());
            }
            Plan::Charging { action: "setAmps", value: Some(value as i64) }
        }
        "open_charge_port" => Plan::ChargePort { verb: "charge-port-open" },
        "close_charge_port" => Plan::ChargePort { verb: "charge-port-close" },
        "sentry_on" => Plan::Sentry { verb: "sentry-on" },
        "sentry_off" => Plan::Sentry { verb: "sentry-off" },
        "start_charging" => Plan::Charging { action: "start", value: None },
        "stop_charging" => Plan::Charging { action: "stop", value: None },
        "climate_on" => Plan::Climate { action: "on", value: None },
        "climate_off" => Plan::Climate { action: "off", value: None },
        "set_climate_temperature" => {
            let value = request.value.ok_or("set_climate_temperature needs a value from 15 to 28.")?;
            Plan::Climate { action: "setTemp", value: Some(value) }
        }
        other => return Err(format!("Unknown command '{other}'.")),
    })
}

fn refused(what: &str) -> String {
    format!(
        "{what} controls are turned off for Home Assistant on this Sentry USB. \
         Turn them on in Settings > Integrations."
    )
}

fn error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "error": message }))).into_response()
}

/// POST /api/integration/v1/command
pub async fn command(State(state): State<AppState>, body: Result<Json<CommandRequest>, JsonRejection>) -> Response {
    let Ok(Json(request)) = body else {
        return error(StatusCode::BAD_REQUEST, "Send the command as JSON.");
    };
    let plan = match plan(&request) {
        Ok(plan) => plan,
        Err(message) => return error(StatusCode::BAD_REQUEST, &message),
    };
    // Read where it is used: a permission turned off in Settings holds from
    // the next command, with no restart.
    let controls = tokio::task::spawn_blocking(|| {
        sentryusb_config::parse_file(sentryusb_config::find_config_path())
            .map(|(active, _)| Controls::from_config(&active))
            .unwrap_or_default()
    })
    .await
    .unwrap_or_default();
    match plan {
        Plan::Charging { .. } | Plan::ChargePort { .. } if !controls.charging => {
            error(StatusCode::FORBIDDEN, &refused("Charging"))
        }
        Plan::Sentry { .. } if !controls.sentry => error(StatusCode::FORBIDDEN, &refused("Sentry Mode")),
        Plan::ChargePort { verb } => {
            info!("[home-assistant] command {}", request.command);
            send_verb(state, verb, "charge port").await
        }
        Plan::Sentry { verb } => {
            info!("[home-assistant] command {}", request.command);
            send_verb(state, verb, "Sentry Mode").await
        }
        Plan::Climate { .. } if !controls.climate => error(StatusCode::FORBIDDEN, &refused("Climate")),
        Plan::Charging { action, value } => {
            info!("[home-assistant] command {}", request.command);
            crate::charging::charging_action(
                State(state),
                Json(crate::charging::ChargingActionRequest::new(action, value)),
            )
            .await
            .into_response()
        }
        Plan::Climate { action, value } => {
            info!("[home-assistant] command {}", request.command);
            crate::climate::climate_action(
                State(state),
                Json(crate::climate::ClimateActionRequest::new(action, value)),
            )
            .await
            .into_response()
        }
    }
}

/// Sends one BLE verb to the car. These verbs do not wake a sleeping car
/// by themselves, so a failure is followed by a wake and one more try.
async fn send_verb(state: AppState, verb: &'static str, what: &str) -> Response {
    let now = chrono::Utc::now().timestamp();
    let store = state.drives.store.clone();
    let healthy = tokio::task::spawn_blocking(move || {
        store.with_read_conn(|conn| -> rusqlite::Result<bool> { Ok(crate::ble::wake_controls_health_is_ok(conn, now)) })
    })
    .await;
    match healthy {
        Ok(Ok(true)) => {}
        Ok(Ok(false)) => {
            return error(
                StatusCode::CONFLICT,
                &format!("The {what} command needs a working Bluetooth connection to the car."),
            );
        }
        _ => return error(StatusCode::INTERNAL_SERVER_ERROR, "The Bluetooth connection could not be checked."),
    }
    let run = |verb: &'static str| async move {
        sentryusb_shell::run_with_timeout(std::time::Duration::from_secs(30), "/root/bin/sentryusb-ble-action", &[verb])
            .await
    };
    let mut sent = run(verb).await;
    if sent.is_err() {
        let _ = run("wake").await;
        sent = run(verb).await;
    }
    match sent {
        Ok(_) => {
            crate::ble::invalidate_latest_sample();
            crate::charging::invalidate_latest_charge();
            let _ = sentryusb_shell::run("systemctl", &["kill", "-s", "SIGUSR1", "sentryusb-telemetry"]).await;
            Json(json!({ "ok": true })).into_response()
        }
        Err(e) => error(StatusCode::BAD_GATEWAY, &format!("The {what} command failed: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(command: &str, value: Option<f64>) -> CommandRequest {
        CommandRequest { command: command.into(), value }
    }

    #[test]
    fn nothing_is_allowed_until_the_owner_turns_it_on() {
        let config = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        assert_eq!(Controls::from_config(&config(&[])), Controls::default());
        assert_eq!(
            Controls::from_config(&config(&[(SENTRY_SETTING, "true")])),
            Controls { charging: false, climate: false, sentry: true }
        );
        assert_eq!(
            Controls::from_config(&config(&[(CHARGING_SETTING, "true"), (CLIMATE_SETTING, "false")])),
            Controls { charging: true, climate: false, sentry: false }
        );
        assert_eq!(
            Controls::from_config(&config(&[(CHARGING_SETTING, ""), (CLIMATE_SETTING, " On ")])),
            Controls { charging: false, climate: true, sentry: false }
        );
        assert_eq!(
            Controls { charging: true, climate: false, sentry: true }.json(),
            json!({ "charging": true, "climate": false, "sentry": true })
        );
    }

    #[test]
    fn commands_map_to_the_dashboard_actions() {
        assert_eq!(plan(&request("set_charge_limit", Some(80.0))), Ok(Plan::Charging { action: "setLimit", value: Some(80) }));
        assert_eq!(plan(&request("start_charging", None)), Ok(Plan::Charging { action: "start", value: None }));
        assert_eq!(plan(&request("stop_charging", Some(1.0))), Ok(Plan::Charging { action: "stop", value: None }));
        assert_eq!(plan(&request("climate_on", None)), Ok(Plan::Climate { action: "on", value: None }));
        assert_eq!(plan(&request("climate_off", None)), Ok(Plan::Climate { action: "off", value: None }));
        assert_eq!(
            plan(&request("set_climate_temperature", Some(21.5))),
            Ok(Plan::Climate { action: "setTemp", value: Some(21.5) })
        );
        assert_eq!(plan(&request("set_charging_amps", Some(16.0))), Ok(Plan::Charging { action: "setAmps", value: Some(16) }));
        assert_eq!(plan(&request("open_charge_port", None)), Ok(Plan::ChargePort { verb: "charge-port-open" }));
        assert_eq!(plan(&request("close_charge_port", None)), Ok(Plan::ChargePort { verb: "charge-port-close" }));
        assert_eq!(plan(&request("sentry_on", None)), Ok(Plan::Sentry { verb: "sentry-on" }));
        assert_eq!(plan(&request("sentry_off", None)), Ok(Plan::Sentry { verb: "sentry-off" }));
        for verb in ["charge-port-open", "charge-port-close", "sentry-on", "sentry-off"] {
            assert!(sentryusb_tesla_ble::actions::parse_verb(verb).is_ok(), "{verb}");
        }
        for bad in [request("set_charging_amps", None), request("set_charging_amps", Some(0.0)),
            request("set_charging_amps", Some(16.5)), request("set_charge_limit", None), request("set_charge_limit", Some(49.0)),
            request("set_charge_limit", Some(80.5)), request("set_charge_limit", Some(101.0)),
            request("set_climate_temperature", None), request("unlock", None), request("", None)] {
            assert!(plan(&bad).is_err(), "{} {:?}", bad.command, bad.value);
        }
    }
}
