//! The Home Assistant integration: a read-only view of this Pi for a Home
//! Assistant on the same network. Version 1 of its API:
//!
//! - `GET /api/integration/v1/info`: open. Which Pi this is and whether
//!   Home Assistant has to sign in.
//! - `POST /api/integration/v1/pair`: signs in with the web login and
//!   answers with an access key.
//! - `GET /api/integration/v1/status`: the status. Needs the access key when
//!   the Pi has a web login; open like the rest of the API when it has none.
//! - `POST /api/integration/v1/check-update`: asks the Pi to check for a new
//!   release now, as the button in Settings does. Same key. It is the one
//!   thing a key may do besides read, and it changes nothing on the Pi.
//!
//! - `POST /api/integration/v1/command`: a car command; see [`control`].
//!   Same key, and only what the owner allowed in Settings > Integrations.
//!
//! `HOME_ASSISTANT_ENABLED=false` in sentryusb.conf turns all of it off:
//! every route under `/api/integration/` then answers 404.
//!
//! - [`control`]: the car commands and their permissions.
//! - [`reading`]: the status values, this Pi's id and the status JSON.
//! - [`keys`]: the access keys.

pub mod control;
pub mod keys;
pub mod reading;

use std::collections::HashMap;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};

use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{ConnectInfo, Path, Request, State};
use axum::http::{Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use tracing::info;

use crate::auth::{AuthState, LoginRefusal, RATE_LIMITED_MESSAGE};
use crate::router::AppState;
use keys::{KeyStore, Verdict};

/// The sentryusb.conf setting. On unless it says otherwise.
pub const SETTING: &str = "HOME_ASSISTANT_ENABLED";
pub const API_VERSION: u32 = 1;

const ROOT: &str = "/api/integration";
pub const INFO_PATH: &str = "/api/integration/v1/info";
pub const PAIR_PATH: &str = "/api/integration/v1/pair";
pub const STATUS_PATH: &str = "/api/integration/v1/status";
pub const CHECK_UPDATE_PATH: &str = "/api/integration/v1/check-update";

pub const TURNED_OFF: &str = "The Home Assistant integration is turned off on this Sentry USB. \
     Turn it on in Settings > Integrations.";
const KEY_MISSING: &str = "An access key is needed. Sign in to this Sentry USB from Home Assistant.";
const KEY_WRONG: &str = "This access key is not valid any more. Sign in to this Sentry USB again from Home Assistant.";
const NOT_READY: &str = "This Sentry USB's storage isn't ready yet. Try again in a moment.";
const WRONG_LOGIN: &str = "The username or password is wrong.";
const NO_WEB_LOGIN: &str = "This Sentry USB has no web login, so no sign-in is needed.";

/// Whether the setting leaves the integration on. Unset, empty and `true`
/// are on, so a Pi set up before the setting existed has it after updating.
/// Off takes saying so: `false` (or `no`, `off`, `0`).
pub fn enabled_in(config: &HashMap<String, String>) -> bool {
    let value = config.get(SETTING).map(|value| value.trim().to_ascii_lowercase());
    !matches!(value.as_deref(), Some("false" | "no" | "off" | "0"))
}

/// The integration's switch and its access keys. Lives in `AuthState`, so
/// the auth middleware and every router share one.
#[derive(Debug)]
pub struct Access {
    enabled: AtomicBool,
    keys: KeyStore,
}

impl Access {
    pub fn new(enabled: bool, keys: KeyStore) -> Self {
        Self { enabled: AtomicBool::new(enabled), keys }
    }

    /// On, with no web login and nothing on disk.
    pub fn open() -> Self {
        Self::new(true, KeyStore::in_memory(None))
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::Relaxed)
    }

    pub fn set_enabled(&self, enabled: bool) {
        if self.enabled.swap(enabled, Ordering::Relaxed) != enabled {
            info!("[integration] the Home Assistant integration is now {}", if enabled { "on" } else { "off" });
        }
    }

    pub fn keys(&self) -> &KeyStore {
        &self.keys
    }
}

/// Reads the setting again after sentryusb.conf was saved, so the wizard's
/// toggle takes effect without a restart.
pub fn reload_setting(auth: &AuthState) {
    if let Ok((active, _)) = sentryusb_config::parse_file(sentryusb_config::find_config_path()) {
        auth.integration().set_enabled(enabled_in(&active));
    }
}

pub(crate) fn is_integration_path(path: &str) -> bool {
    path.strip_prefix(ROOT).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

fn error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "error": message }))).into_response()
}

fn unauthorized(message: &str) -> Response {
    let mut response = error(StatusCode::UNAUTHORIZED, message);
    response.headers_mut().insert(header::WWW_AUTHENTICATE, header::HeaderValue::from_static("Bearer"));
    response
}

fn unix_now() -> i64 {
    Utc::now().timestamp()
}

/// The key of an `Authorization: Bearer <key>` header.
fn bearer_key(req: &Request) -> Option<&str> {
    let value = req.headers().get(header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, key) = value.trim().split_once(' ')?;
    let key = key.trim();
    (scheme.eq_ignore_ascii_case("bearer") && !key.is_empty()).then_some(key)
}

/// Decides every request under `/api/integration/`; called by the auth
/// middleware, which hands no such request to anything else.
///
/// Off: 404. On: `info` and `pair` are open; everything else is open on a
/// Pi without a web login and needs an access key on one with it. A key
/// only reads (GET or HEAD), and may ask for an update check. A web session
/// or a request from the Pi itself is not a key: this is the one part of the
/// API that asks for its own.
pub(crate) async fn gate(auth: &AuthState, req: Request, next: Next) -> Response {
    let access = auth.integration();
    if !access.is_enabled() {
        return error(StatusCode::NOT_FOUND, TURNED_OFF);
    }
    let path = req.uri().path();
    if path == INFO_PATH || path == PAIR_PATH || !auth.auth_required() {
        return next.run(req).await;
    }
    let allowed = key_may(req.method(), path);
    let Some(key) = bearer_key(&req).filter(|_| allowed) else {
        return unauthorized(KEY_MISSING);
    };
    match access.keys().verify(key, unix_now()) {
        Verdict::Valid => next.run(req).await,
        Verdict::Invalid => unauthorized(KEY_WRONG),
        Verdict::Unavailable => error(StatusCode::SERVICE_UNAVAILABLE, NOT_READY),
    }
}

/// What an access key is good for: reading, asking for an update check, and
/// sending a car command (which the owner's permissions then allow or not).
fn key_may(method: &Method, path: &str) -> bool {
    matches!(*method, Method::GET | Method::HEAD)
        || (*method == Method::POST && (path == CHECK_UPDATE_PATH || path == control::COMMAND_PATH))
}

/// What never changes while the daemon runs: this Pi's id and board model.
fn identity() -> Option<&'static (String, String)> {
    static IDENTITY: OnceLock<(String, String)> = OnceLock::new();
    if let Some(identity) = IDENTITY.get() {
        return Some(identity);
    }
    let id = reading::device_id()?;
    Some(IDENTITY.get_or_init(|| (id, crate::status::get_sbc_model())))
}

fn no_identity() -> (StatusCode, Json<Value>) {
    crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, "This Sentry USB has no stable id to report.")
}

fn info_json(id: &str, model: &str, version: &str, auth_required: bool, car_enabled: bool) -> Value {
    json!({
        "id": id,
        "name": "Sentry USB",
        "version": version,
        "model": model,
        "api": API_VERSION,
        "auth_required": auth_required,
        "car_enabled": car_enabled,
    })
}

/// GET /api/integration/v1/info
///
/// Open, and safe to be: nothing here says where the car is, which car it
/// is or who owns it. Reads two small files and never the car.
pub async fn info(State(auth): State<AuthState>) -> (StatusCode, Json<Value>) {
    let read = tokio::task::spawn_blocking(|| {
        let (id, model) = identity()?;
        Some((id, model, crate::update::read_current_version(), crate::ble::is_ble_enabled()))
    });
    match read.await.ok().flatten() {
        Some((id, model, version, car_enabled)) => {
            (StatusCode::OK, Json(info_json(id, model, &version, auth.auth_required(), car_enabled)))
        }
        None => no_identity(),
    }
}

/// GET /api/integration/v1/status
///
/// The values the daemon already has; asking for them sends nothing to the
/// car. `gate` has checked the access key by the time this runs.
pub async fn status(State(state): State<AppState>) -> (StatusCode, Json<Value>) {
    let Some((id, _)) = tokio::task::spawn_blocking(identity).await.ok().flatten() else {
        return no_identity();
    };
    let reading = reading::collect(state).await;
    (StatusCode::OK, Json(reading::status_json(id, &reading, Utc::now())))
}

/// POST /api/integration/v1/check-update
///
/// Checks GitHub for a new Sentry USB release, as "Check for Updates" in
/// Settings does, and answers with what it found. Installs nothing. 502 when
/// the check could not reach GitHub.
pub async fn check_update() -> Response {
    match crate::update::check_for_integration().await {
        Ok(found) => Json(json!({
            "update_available": found.available,
            "latest_version": found.latest_version,
        }))
        .into_response(),
        Err(message) => error(StatusCode::BAD_GATEWAY, &message),
    }
}

#[derive(Deserialize)]
pub struct PairRequest {
    #[serde(default)]
    username: String,
    #[serde(default)]
    password: String,
    #[serde(default)]
    client_name: Option<String>,
    /// The access key this client held until now, when it signs in again.
    #[serde(default)]
    replaces: Option<String>,
}

/// POST /api/integration/v1/pair
///
/// Body: `{"username": …, "password": …, "client_name": …, "replaces": …}`
/// (the name is optional; `replaces` is the key a client signing in again
/// held before, which the new key then takes the place of). Checks the web login exactly as the login page does, lockout
/// included, and answers `{"access_key": …}`: a new read-only key for
/// `/api/integration/*`, shown this once. Neither the password nor the key
/// is logged.
pub async fn pair(
    State(auth): State<AuthState>,
    ConnectInfo(addr): ConnectInfo<std::net::SocketAddr>,
    body: Result<Json<PairRequest>, JsonRejection>,
) -> Response {
    if !auth.auth_required() {
        return error(StatusCode::CONFLICT, NO_WEB_LOGIN);
    }
    let Ok(Json(request)) = body else {
        return error(StatusCode::BAD_REQUEST, "Send the web login's username and password as JSON.");
    };
    let ip = addr.ip().to_canonical().to_string();
    match auth.check_login(&ip, &request.username, &request.password) {
        Ok(()) => {}
        Err(LoginRefusal::RateLimited) => return error(StatusCode::TOO_MANY_REQUESTS, RATE_LIMITED_MESSAGE),
        Err(LoginRefusal::WrongCredentials) => return error(StatusCode::UNAUTHORIZED, WRONG_LOGIN),
    }
    let name = keys::clean_name(request.client_name.as_deref());
    let Some(key) = auth.integration().keys().create(&name, unix_now()) else {
        return error(StatusCode::SERVICE_UNAVAILABLE, NOT_READY);
    };
    let replaced = request.replaces.as_deref().is_some_and(|old| auth.integration().keys().revoke_key(old, unix_now()));
    info!("[integration] {:?} signed in from {}{}", name, ip, if replaced { ", replacing its earlier key" } else { "" });
    let mut response = Json(json!({ "access_key": key })).into_response();
    response.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
    response
}

fn rfc3339(unix: i64) -> Option<String> {
    DateTime::<Utc>::from_timestamp(unix, 0).map(|time| time.to_rfc3339_opts(SecondsFormat::Secs, true))
}

/// GET /api/home-assistant
///
/// For the Settings page (behind the web login like the rest of the API):
/// whether the integration is on, whether Home Assistant has to sign in,
/// and the Home Assistant connections that exist.
pub async fn connections(State(auth): State<AuthState>) -> (StatusCode, Json<Value>) {
    let connections: Vec<Value> = auth
        .integration()
        .keys()
        .list()
        .into_iter()
        .map(|connection| {
            json!({
                "id": connection.id,
                "name": connection.name,
                "created_at": rfc3339(connection.created),
                "last_used_at": connection.last_used.and_then(rfc3339),
            })
        })
        .collect();
    (
        StatusCode::OK,
        Json(json!({
            "enabled": auth.integration().is_enabled(),
            "auth_required": auth.auth_required(),
            "connections": connections,
        })),
    )
}

/// DELETE /api/home-assistant/connections/{id}
///
/// Cuts one Home Assistant off: its key stops working at once.
pub async fn revoke_connection(State(auth): State<AuthState>, Path(id): Path<String>) -> (StatusCode, Json<Value>) {
    if auth.integration().keys().revoke(&id, unix_now()) {
        info!("[integration] a Home Assistant connection was revoked");
        crate::json_ok()
    } else {
        crate::json_error(StatusCode::NOT_FOUND, "That connection is not on this Sentry USB any more.")
    }
}

/// The routes that need nothing but the auth state, so the full and the
/// degraded router serve the same ones: `info`, `pair`, and the Settings
/// page's list of connections.
pub fn routes<S>() -> axum::Router<S>
where
    S: Clone + Send + Sync + 'static,
    AuthState: axum::extract::FromRef<S>,
{
    use axum::routing::{delete, get, post};
    axum::Router::new()
        .route(INFO_PATH, get(info))
        .route(PAIR_PATH, post(pair))
        .route(CHECK_UPDATE_PATH, post(check_update))
        .route("/api/home-assistant", get(connections))
        .route("/api/home-assistant/connections/{id}", delete(revoke_connection))
}

#[cfg(test)]
mod tests;
