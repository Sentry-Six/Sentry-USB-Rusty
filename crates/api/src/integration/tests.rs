//! The integration's routes behind the real auth middleware.

use super::*;
use axum::Router;
use axum::body::Body;
use axum::routing::{get, post};
use tower::ServiceExt;

const SESSION_COOKIE: &str = "sentryusb_session";

/// Laid out like the real server: the integration's routes, a stand-in for
/// the status (the real one needs the drive database; `reading` tests its
/// JSON), two other API routes, and the auth middleware around all of it.
fn app(auth: &AuthState) -> Router {
    Router::new()
        .merge(routes())
        .route(STATUS_PATH, get(|| async { Json(json!({ "status": "read" })) }).post(|| async { "written" }))
        .route("/api/config", get(|| async { "config" }))
        .route("/api/auth/login", post(crate::auth::handle_login))
        .with_state(auth.clone())
        .layer(axum::middleware::from_fn_with_state(auth.clone(), crate::auth::auth_middleware))
}

struct Call<'a> {
    method: &'a str,
    path: &'a str,
    key: Option<&'a str>,
    cookie: Option<String>,
    body: Option<Value>,
    peer: &'a str,
}

fn call<'a>(method: &'a str, path: &'a str) -> Call<'a> {
    Call { method, path, key: None, cookie: None, body: None, peer: "192.168.50.2:5000" }
}

impl<'a> Call<'a> {
    fn key(mut self, key: &'a str) -> Self {
        self.key = Some(key);
        self
    }

    fn session(mut self, token: &str) -> Self {
        self.cookie = Some(format!("{SESSION_COOKIE}={token}"));
        self
    }

    fn body(mut self, body: Value) -> Self {
        self.body = Some(body);
        self
    }

    fn peer(mut self, peer: &'a str) -> Self {
        self.peer = peer;
        self
    }

    async fn send(self, auth: &AuthState) -> (StatusCode, Value) {
        let (status, _, body) = self.send_with_headers(auth).await;
        (status, body)
    }

    async fn send_with_headers(self, auth: &AuthState) -> (StatusCode, axum::http::HeaderMap, Value) {
        let mut request = Request::builder().method(self.method).uri(self.path);
        if let Some(key) = self.key {
            request = request.header("authorization", format!("Bearer {key}"));
        }
        if let Some(cookie) = &self.cookie {
            request = request.header("cookie", cookie);
        }
        let body = match &self.body {
            Some(body) => {
                request = request.header("content-type", "application/json");
                Body::from(body.to_string())
            }
            None => Body::empty(),
        };
        let mut request = request.body(body).unwrap();
        request.extensions_mut().insert(ConnectInfo::<std::net::SocketAddr>(self.peer.parse().unwrap()));
        let response = app(auth).oneshot(request).await.unwrap();
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap();
        let body = serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()));
        (status, headers, body)
    }
}

fn login(password: &str) -> Value {
    json!({ "username": "admin", "password": password })
}

async fn sign_in(auth: &AuthState) -> String {
    let (status, answer) = call("POST", PAIR_PATH).body(login("secret")).send(auth).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    answer["access_key"].as_str().expect("an access key").to_string()
}

fn with_login() -> AuthState {
    AuthState::for_tests("admin", "secret", true)
}

fn without_login() -> AuthState {
    AuthState::for_tests("", "", true)
}

#[test]
fn the_setting_is_on_unless_it_says_off() {
    let config = |value: Option<&str>| -> HashMap<String, String> {
        value.map(|value| (SETTING.to_string(), value.to_string())).into_iter().collect()
    };
    for on in [None, Some(""), Some("  "), Some("true"), Some("TRUE"), Some("yes"), Some("1"), Some("anything")] {
        assert!(enabled_in(&config(on)), "{on:?}");
    }
    for off in ["false", "False", " false ", "no", "off", "0"] {
        assert!(!enabled_in(&config(Some(off))), "{off:?}");
    }
}

#[test]
fn only_paths_under_the_integration_are_the_integration() {
    for path in ["/api/integration", "/api/integration/", INFO_PATH, PAIR_PATH, STATUS_PATH, "/api/integration/v2/x"] {
        assert!(is_integration_path(path), "{path}");
    }
    for path in ["/api/integrations", "/api/integration-keys", "/api/home-assistant", "/api/config", "/integration/v1/info"] {
        assert!(!is_integration_path(path), "{path}");
    }
}

#[tokio::test]
async fn info_is_open_and_says_whether_a_sign_in_is_needed() {
    for (auth, auth_required) in [(with_login(), true), (without_login(), false)] {
        let (status, info) = call("GET", INFO_PATH).send(&auth).await;
        assert_eq!(status, StatusCode::OK, "{info}");
        let mut keys: Vec<&str> = info.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["api", "auth_required", "car_enabled", "id", "model", "name", "version"]);
        let id = info["id"].as_str().unwrap();
        assert_eq!(id.len(), 10);
        assert!(id.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert_eq!(info["name"], "Sentry USB");
        assert_eq!(info["api"], 1);
        assert_eq!(info["auth_required"], auth_required);
        assert!(info["version"].is_string() && info["model"].is_string() && info["car_enabled"].is_boolean());
    }
}

#[test]
fn info_has_the_contract_shape_and_nothing_about_where_the_car_is() {
    let info = info_json("e67c0589bb", "Raspberry Pi 5 Model B Rev 1.1", "v2026.49.4", true, true);
    assert_eq!(
        info,
        json!({
            "id": "e67c0589bb", "name": "Sentry USB", "version": "v2026.49.4",
            "model": "Raspberry Pi 5 Model B Rev 1.1", "api": 1, "auth_required": true, "car_enabled": true,
        })
    );
    let text = info.to_string().to_lowercase();
    for word in reading::LOCATION_WORDS.iter().chain(&["vin", "serial"]) {
        assert!(!text.contains(word), "info mentions {word}");
    }
}

#[tokio::test]
async fn signing_in_gives_a_key_that_reads_the_status_and_opens_nothing_else() {
    let auth = with_login();
    let (status, headers, answer) = call("POST", PAIR_PATH)
        .body(json!({ "username": "admin", "password": "secret", "client_name": "Home Assistant" }))
        .send_with_headers(&auth)
        .await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(headers["cache-control"], "no-store");
    assert_eq!(answer.as_object().unwrap().len(), 1, "only the key is returned");
    let key = answer["access_key"].as_str().unwrap();
    assert!(key.starts_with(keys::KEY_PREFIX));

    assert_eq!(call("GET", STATUS_PATH).key(key).send(&auth).await, (StatusCode::OK, json!({ "status": "read" })));

    // The key is for the integration only.
    for path in ["/api/config", "/api/home-assistant"] {
        let (status, answer) = call("GET", path).key(key).send(&auth).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{path} opened with an access key: {answer}");
    }
    let (status, _) = call("DELETE", "/api/home-assistant/connections/anything").key(key).send(&auth).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    // And only for reading.
    let (status, answer) = call("POST", STATUS_PATH).key(key).send(&auth).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{answer}");
    // A path the integration doesn't have is still nothing.
    let (status, _) = call("GET", "/api/integration/v1/unknown").key(key).send(&auth).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn the_status_answers_401_in_plain_english_without_a_valid_key() {
    let auth = with_login();
    let key = sign_in(&auth).await;
    let session = auth.create_session().unwrap();

    let (status, headers, answer) = call("GET", STATUS_PATH).send_with_headers(&auth).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(headers["www-authenticate"], "Bearer");
    assert_eq!(answer, json!({ "error": KEY_MISSING }));

    // The same key with its last digit changed (a key can already end in 0).
    let last = if key.ends_with('0') { '1' } else { '0' };
    let wrong = format!("{}{last}", &key[..key.len() - 1]);
    for bad in [wrong.as_str(), "susb_", "not-a-key", &session] {
        let (status, answer) = call("GET", STATUS_PATH).key(bad).send(&auth).await;
        assert_eq!((status, answer), (StatusCode::UNAUTHORIZED, json!({ "error": KEY_WRONG })), "{bad}");
    }
    // Neither a web session nor a request from the Pi itself stands in for a key.
    let (status, _) = call("GET", STATUS_PATH).session(&session).send(&auth).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = call("GET", STATUS_PATH).peer("127.0.0.1:5000").send(&auth).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = call("GET", "/api/integration/v1/unknown").send(&auth).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_wrong_password_is_401_and_counts_toward_the_web_login_lockout() {
    let auth = with_login();
    let peer = "192.168.50.31:5000";
    for attempt in 1..=5 {
        let (status, answer) = call("POST", PAIR_PATH).body(login("guess")).peer(peer).send(&auth).await;
        assert_eq!((status, answer), (StatusCode::UNAUTHORIZED, json!({ "error": WRONG_LOGIN })), "attempt {attempt}");
    }
    // Locked out now, even with the right password, here and on the login page.
    let locked = (StatusCode::TOO_MANY_REQUESTS, json!({ "error": RATE_LIMITED_MESSAGE }));
    assert_eq!(call("POST", PAIR_PATH).body(login("secret")).peer(peer).send(&auth).await, locked);
    assert_eq!(call("POST", "/api/auth/login").body(login("secret")).peer(peer).send(&auth).await, locked);
    assert!(auth.integration().keys().list().is_empty());
    // Another address is not.
    let (status, _) = call("POST", PAIR_PATH).body(login("secret")).peer("192.168.50.32:5000").send(&auth).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn failed_web_logins_lock_the_sign_in_out_too() {
    let auth = with_login();
    let peer = "192.168.50.41:5000";
    for _ in 0..5 {
        let (status, _) = call("POST", "/api/auth/login").body(login("guess")).peer(peer).send(&auth).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }
    let (status, _) = call("POST", PAIR_PATH).body(login("secret")).peer(peer).send(&auth).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn a_sign_in_without_a_username_and_password_is_refused() {
    let auth = with_login();
    let peer = "192.168.50.51:5000";
    let (status, answer) = call("POST", PAIR_PATH).peer(peer).send(&auth).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
    assert!(answer["error"].is_string());
    for body in [json!({}), json!({ "username": "admin" }), json!({ "username": "", "password": "" })] {
        let (status, answer) = call("POST", PAIR_PATH).body(body).peer(peer).send(&auth).await;
        assert_eq!((status, answer), (StatusCode::UNAUTHORIZED, json!({ "error": WRONG_LOGIN })));
    }
}

#[tokio::test]
async fn without_a_web_login_no_sign_in_is_needed_or_possible() {
    let auth = without_login();
    assert_eq!(
        call("POST", PAIR_PATH).body(login("secret")).send(&auth).await,
        (StatusCode::CONFLICT, json!({ "error": NO_WEB_LOGIN }))
    );
    // Open, like the rest of the API on a Pi without a web login.
    assert_eq!(call("GET", STATUS_PATH).send(&auth).await, (StatusCode::OK, json!({ "status": "read" })));
    assert_eq!(call("GET", STATUS_PATH).key("susb_anything").send(&auth).await.0, StatusCode::OK);
    assert!(auth.integration().keys().list().is_empty());
}

#[tokio::test]
async fn turned_off_every_integration_route_is_404() {
    let turned_off = (StatusCode::NOT_FOUND, json!({ "error": TURNED_OFF }));
    for auth in [with_login(), without_login()] {
        let key = if auth.auth_required() { sign_in(&auth).await } else { String::new() };
        auth.integration().set_enabled(false);
        for (method, path) in [
            ("GET", INFO_PATH),
            ("POST", PAIR_PATH),
            ("GET", STATUS_PATH),
            ("GET", "/api/integration"),
            ("GET", "/api/integration/v1/unknown"),
        ] {
            let sent = call(method, path).key(&key).body(login("secret")).peer("127.0.0.1:5000");
            assert_eq!(sent.send(&auth).await, turned_off, "{method} {path}");
        }
        // The rest of the API is as it was.
        let expected = if auth.auth_required() { StatusCode::UNAUTHORIZED } else { StatusCode::OK };
        assert_eq!(call("GET", "/api/config").send(&auth).await.0, expected);

        // Back on, the same key works again: off is not a sign-out.
        auth.integration().set_enabled(true);
        assert_eq!(call("GET", INFO_PATH).send(&auth).await.0, StatusCode::OK);
        if auth.auth_required() {
            assert_eq!(call("GET", STATUS_PATH).key(&key).send(&auth).await.0, StatusCode::OK);
        }
    }
}

#[tokio::test]
async fn a_changed_web_password_signs_home_assistant_out() {
    let folder = tempfile::tempdir().unwrap();
    let before = AuthState::for_tests_in(Some(folder.path()), "admin", "secret", true);
    let key = sign_in(&before).await;
    assert_eq!(call("GET", STATUS_PATH).key(&key).send(&before).await.0, StatusCode::OK);

    // The daemon restarts with the same login: still signed in.
    let restarted = AuthState::for_tests_in(Some(folder.path()), "admin", "secret", true);
    assert_eq!(call("GET", STATUS_PATH).key(&key).send(&restarted).await.0, StatusCode::OK);

    // It restarts with another password: signed out, and Home Assistant is told so.
    let changed = AuthState::for_tests_in(Some(folder.path()), "admin", "another", true);
    assert_eq!(
        call("GET", STATUS_PATH).key(&key).send(&changed).await,
        (StatusCode::UNAUTHORIZED, json!({ "error": KEY_WRONG }))
    );
    assert!(changed.integration().keys().list().is_empty());
}

#[tokio::test]
async fn turning_the_web_login_off_and_on_again_signs_home_assistant_out() {
    let folder = tempfile::tempdir().unwrap();
    let key = sign_in(&AuthState::for_tests_in(Some(folder.path()), "admin", "secret", true)).await;

    let off = AuthState::for_tests_in(Some(folder.path()), "", "", true);
    assert!(off.integration().keys().list().is_empty());
    let on_again = AuthState::for_tests_in(Some(folder.path()), "admin", "secret", true);
    assert_eq!(call("GET", STATUS_PATH).key(&key).send(&on_again).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn settings_lists_the_connections_and_revokes_one() {
    let auth = with_login();
    let session = auth.create_session().unwrap();
    let first = sign_in(&auth).await;
    let (_, second) = call("POST", PAIR_PATH)
        .body(json!({ "username": "admin", "password": "secret", "client_name": "  Kitchen\n<b>tablet</b>  " }))
        .send(&auth)
        .await;
    let second = second["access_key"].as_str().unwrap().to_string();
    assert_eq!(call("GET", STATUS_PATH).key(&first).send(&auth).await.0, StatusCode::OK);

    // The list is for the signed-in web UI.
    assert_eq!(call("GET", "/api/home-assistant").send(&auth).await.0, StatusCode::UNAUTHORIZED);
    let (status, listed) = call("GET", "/api/home-assistant").session(&session).send(&auth).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed["enabled"], true);
    assert_eq!(listed["auth_required"], true);
    let connections = listed["connections"].as_array().unwrap();
    assert_eq!(connections.len(), 2);
    let named = |name: &str| connections.iter().find(|c| c["name"] == name).unwrap_or_else(|| panic!("{name} in {listed}"));
    let (used, unused) = (named("Home Assistant"), named("Kitchen btablet/b"));
    for connection in connections {
        let mut keys: Vec<&str> = connection.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["created_at", "id", "last_used_at", "name"], "no key or hash is listed");
        assert!(DateTime::parse_from_rfc3339(connection["created_at"].as_str().unwrap()).is_ok());
    }
    assert!(used["last_used_at"].is_string());
    assert!(unused["last_used_at"].is_null());
    let text = listed.to_string();
    assert!(!text.contains(&first) && !text.contains(&second));

    // Revoking one cuts that Home Assistant off at once and leaves the other.
    let revoke = format!("/api/home-assistant/connections/{}", used["id"].as_str().unwrap());
    assert_eq!(call("DELETE", &revoke).send(&auth).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(call("DELETE", &revoke).session(&session).send(&auth).await.0, StatusCode::OK);
    assert_eq!(call("GET", STATUS_PATH).key(&first).send(&auth).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(call("GET", STATUS_PATH).key(&second).send(&auth).await.0, StatusCode::OK);
    let (status, answer) = call("DELETE", &revoke).session(&session).send(&auth).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(answer["error"].is_string());
}

#[tokio::test]
async fn the_settings_list_says_no_sign_in_is_needed_without_a_web_login() {
    let auth = without_login();
    let (status, listed) = call("GET", "/api/home-assistant").send(&auth).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed, json!({ "enabled": true, "auth_required": false, "connections": [] }));
    auth.integration().set_enabled(false);
    assert_eq!(call("GET", "/api/home-assistant").send(&auth).await.1["enabled"], false);
}

#[test]
fn a_key_reads_and_may_ask_for_an_update_check_and_nothing_else() {
    assert!(key_may(&Method::GET, STATUS_PATH));
    assert!(key_may(&Method::HEAD, STATUS_PATH));
    assert!(key_may(&Method::POST, CHECK_UPDATE_PATH));
    for method in [Method::POST, Method::PUT, Method::PATCH, Method::DELETE] {
        assert!(!key_may(&method, STATUS_PATH), "{method}");
    }
    for method in [Method::PUT, Method::PATCH, Method::DELETE] {
        assert!(!key_may(&method, CHECK_UPDATE_PATH), "{method}");
    }
    assert!(!key_may(&Method::POST, "/api/integration/v1/check-update/"));
    // A car command may be sent; whether it runs is the owner's permission.
    assert!(key_may(&Method::POST, control::COMMAND_PATH));
    for method in [Method::PUT, Method::PATCH, Method::DELETE] {
        assert!(!key_may(&method, control::COMMAND_PATH), "{method}");
    }
}

#[tokio::test]
async fn an_update_check_needs_the_key_and_is_404_when_turned_off() {
    let auth = AuthState::for_tests("admin", "secret", true);
    let (status, answer) = call("POST", CHECK_UPDATE_PATH).send(&auth).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(answer["error"], KEY_MISSING);
    let (status, answer) = call("POST", CHECK_UPDATE_PATH).key("susb_not_a_key").send(&auth).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(answer["error"], KEY_WRONG);

    let off = AuthState::for_tests("admin", "secret", false);
    let (status, _) = call("POST", CHECK_UPDATE_PATH).send(&off).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}
