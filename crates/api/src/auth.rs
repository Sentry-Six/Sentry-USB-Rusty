use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::Request;
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::Response;
use ring::rand::{SecureRandom, SystemRandom};
use serde_json;
use tracing::{info, warn};

const SESSION_COOKIE_NAME: &str = "sentryusb_session";
const SESSION_TTL: Duration = Duration::from_secs(24 * 60 * 60); // 24 hours
const CLEANUP_INTERVAL: Duration = Duration::from_secs(60 * 60); // 1 hour

/// Authentication state shared across the application.
#[derive(Clone)]
pub struct AuthState {
    inner: std::sync::Arc<AuthInner>,
}

struct AuthInner {
    username: String,
    password: String,
    sessions: RwLock<HashMap<String, SystemTime>>,
    sessions_file: PathBuf,
    /// The Home Assistant integration's switch and access keys. A key opens
    /// `/api/integration/*` and nothing else; see `auth_middleware`.
    integration: crate::integration::Access,
}

/// Why a sign-in was turned away.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LoginRefusal {
    /// Too many failed attempts from this address; see `LOGIN_RATE_WINDOW`.
    RateLimited,
    WrongCredentials,
}

/// What the web login answers while an address is locked out. The Home
/// Assistant sign-in answers the same.
pub(crate) const RATE_LIMITED_MESSAGE: &str = "Too many failed attempts — try again in a few minutes";

impl AuthState {
    /// Create authentication state with no credentials.
    pub fn disabled() -> Self {
        Self::with_login("", "", PathBuf::new(), crate::integration::Access::open())
    }

    fn with_login(
        username: &str,
        password: &str,
        sessions_file: PathBuf,
        integration: crate::integration::Access,
    ) -> Self {
        AuthState {
            inner: std::sync::Arc::new(AuthInner {
                username: username.to_string(),
                password: password.to_string(),
                sessions: RwLock::new(HashMap::new()),
                sessions_file,
                integration,
            }),
        }
    }

    /// A state for tests: this web login (none when either part is empty),
    /// nothing on disk, and the Home Assistant integration on or off.
    #[cfg(test)]
    pub(crate) fn for_tests(username: &str, password: &str, integration_enabled: bool) -> Self {
        Self::for_tests_in(None, username, password, integration_enabled)
    }

    /// As `for_tests`, with the Home Assistant keys kept in `folder` the way
    /// `init_auth` keeps them on `/mutable`.
    #[cfg(test)]
    pub(crate) fn for_tests_in(
        folder: Option<&Path>,
        username: &str,
        password: &str,
        integration_enabled: bool,
    ) -> Self {
        use crate::integration::keys::KeyStore;
        let login = (!username.is_empty() && !password.is_empty()).then_some((username, password));
        let keys = match folder {
            Some(folder) => KeyStore::in_folder(folder, login),
            None => KeyStore::in_memory(login),
        };
        Self::with_login(username, password, PathBuf::new(), crate::integration::Access::new(integration_enabled, keys))
    }

    /// The Home Assistant integration's switch and access keys.
    pub fn integration(&self) -> &crate::integration::Access {
        &self.inner.integration
    }

    /// The one check of a username and password: the web login and the Home
    /// Assistant sign-in both go through it, so they share the lockout.
    /// A failure counts toward the lockout of `ip`.
    pub(crate) fn check_login(&self, ip: &str, username: &str, password: &str) -> Result<(), LoginRefusal> {
        if login_rate_limited(ip) {
            warn!("[auth] Login rate limit hit for {}", ip);
            return Err(LoginRefusal::RateLimited);
        }
        if !self.check_credentials(username, password) {
            record_login_failure(ip);
            warn!("[auth] Failed login attempt for user {:?} from {}", username, ip);
            return Err(LoginRefusal::WrongCredentials);
        }
        Ok(())
    }

    /// Whether authentication is required.
    pub fn auth_required(&self) -> bool {
        // Partial credentials cannot authenticate anyone, so either blank field
        // disables the gate.
        !self.inner.username.is_empty() && !self.inner.password.is_empty()
    }

    /// Create a new session token.
    pub fn create_session(&self) -> Option<String> {
        let rng = SystemRandom::new();
        let mut bytes = [0u8; 32];
        if rng.fill(&mut bytes).is_err() {
            warn!("[auth] crypto random failed");
            return None;
        }
        let token = hex::encode(bytes);

        let expiry = SystemTime::now() + SESSION_TTL;
        if let Ok(mut sessions) = self.inner.sessions.write() {
            sessions.insert(token.clone(), expiry);
        }
        self.save_to_disk();
        Some(token)
    }

    /// Validate a session token.
    pub fn validate_session(&self, token: &str) -> bool {
        if let Ok(sessions) = self.inner.sessions.read() {
            if let Some(expiry) = sessions.get(token) {
                return SystemTime::now() < *expiry;
            }
        }
        false
    }

    /// Remove a session.
    pub fn remove_session(&self, token: &str) {
        if let Ok(mut sessions) = self.inner.sessions.write() {
            sessions.remove(token);
        }
        self.save_to_disk();
    }

    /// Constant-time credential comparison.
    pub fn check_credentials(&self, username: &str, password: &str) -> bool {
        let u_match = constant_time_eq(username.as_bytes(), self.inner.username.as_bytes());
        let p_match = constant_time_eq(password.as_bytes(), self.inner.password.as_bytes());
        u_match && p_match
    }

    /// Start the background cleanup task.
    pub fn start_cleanup_task(&self) {
        let state = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(CLEANUP_INTERVAL).await;
                let mut removed = 0;
                if let Ok(mut sessions) = state.inner.sessions.write() {
                    let now = SystemTime::now();
                    sessions.retain(|_, expiry| {
                        if now >= *expiry {
                            removed += 1;
                            false
                        } else {
                            true
                        }
                    });
                }
                if removed > 0 {
                    state.save_to_disk();
                }
            }
        });
    }

    /// What ties saved sessions to the login they were made with: sessions
    /// saved under another username or password are not restored.
    fn login_mark(&self) -> String {
        let mut input = b"sentryusb-sessions\0".to_vec();
        input.extend_from_slice(self.inner.username.as_bytes());
        input.push(0);
        input.extend_from_slice(self.inner.password.as_bytes());
        hex::encode(ring::digest::digest(&ring::digest::SHA256, &input))
    }

    fn load_from_disk(&self) {
        let path = &self.inner.sessions_file;
        let Ok(data) = std::fs::read_to_string(path) else { return };
        let Ok(stored) = serde_json::from_str::<StoredSessions>(&data) else { return };
        if stored.login != self.login_mark() {
            return;
        }

        let mut loaded = 0;
        if let Ok(mut sessions) = self.inner.sessions.write() {
            let now = SystemTime::now();
            for (token, unix) in stored.sessions {
                let expiry = UNIX_EPOCH + Duration::from_secs(unix as u64);
                if now < expiry {
                    sessions.insert(token, expiry);
                    loaded += 1;
                }
            }
        }
        if loaded > 0 {
            info!("[auth] Restored {} active sessions from disk", loaded);
        }
    }

    fn save_to_disk(&self) {
        let path = &self.inner.sessions_file;
        if path.as_os_str().is_empty() {
            return;
        }
        let sessions: HashMap<String, i64> = if let Ok(sessions) = self.inner.sessions.read() {
            sessions
                .iter()
                .filter_map(|(token, expiry)| {
                    expiry
                        .duration_since(UNIX_EPOCH)
                        .ok()
                        .map(|d| (token.clone(), d.as_secs() as i64))
                })
                .collect()
        } else {
            return;
        };

        let stored = StoredSessions { login: self.login_mark(), sessions };
        if let Ok(data) = serde_json::to_vec(&stored) {
            // Session tokens are bearer credentials: the file is created for
            // root only, then moved into place.
            let staged = path.with_extension("json.new");
            let written = {
                use std::io::Write;
                let mut options = std::fs::OpenOptions::new();
                options.write(true).create(true).truncate(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                options.open(&staged).and_then(|mut file| file.write_all(&data))
            };
            if written.and_then(|()| std::fs::rename(&staged, path)).is_err() {
                let _ = std::fs::remove_file(&staged);
            }
        }
    }
}

/// The sessions file: who was signed in, and the login they signed in with.
#[derive(serde::Serialize, serde::Deserialize)]
struct StoredSessions {
    login: String,
    sessions: HashMap<String, i64>,
}

/// Initialize authentication from the config file.
pub fn init_auth() -> AuthState {
    let config_path = sentryusb_config::find_config_path();
    // On the data partition: the file used to sit beside the config, on the
    // system drive, which is read-only on a set-up Pi. Sign-ins were then
    // never saved, and every restart, an update's included, signed the
    // browser out.
    let sessions_file = Path::new(sentryusb_config::mutable_dir()).join(".sentryusb-sessions.json");

    let (active, _, _) = match sentryusb_config::parse_file(config_path) {
        Ok((a, c)) => (a, c, ()),
        Err(e) => {
            warn!("[auth] Could not read config for web auth: {}", e);
            return AuthState::disabled();
        }
    };

    let username = active.get("WEB_USERNAME").cloned().unwrap_or_default();
    let password = active.get("WEB_PASSWORD").cloned().unwrap_or_default();

    if !username.is_empty() {
        info!("[auth] Web authentication enabled for user {:?}", username);
    }

    // Home Assistant's access keys stand for this web login. Opening the
    // store with the login read just now is what signs Home Assistant out
    // when the password changed or the login was switched off: the daemon
    // reads the login only here, at start.
    let login = (!username.is_empty() && !password.is_empty()).then_some((username.as_str(), password.as_str()));
    let integration = crate::integration::Access::new(
        crate::integration::enabled_in(&active),
        integration_keys(login),
    );
    let state = AuthState::with_login(&username, &password, sessions_file, integration);

    state.load_from_disk();
    state.start_cleanup_task();
    state
}

/// Home Assistant's keys live on the data partition. On a Pi that is the
/// `/mutable` mount point, which exists, empty, until the partition is
/// mounted: the store must not read that as "no keys", or a valid key is
/// refused and Home Assistant asks its owner to sign in again. A folder
/// chosen with SENTRYUSB_MUTABLE_DIR (development) is used as it is.
fn integration_keys(login: Option<(&str, &str)>) -> crate::integration::keys::KeyStore {
    use crate::integration::keys::KeyStore;
    let folder = sentryusb_config::mutable_dir();
    if folder == "/mutable" {
        KeyStore::in_mounted_folder(Path::new(folder), login, |folder| {
            sentryusb_drives::storage::is_separate_mount(&folder.to_string_lossy())
        })
    } else {
        KeyStore::in_folder(Path::new(folder), login)
    }
}

/// True when setup has written a completion marker.
///
/// Both boot paths are supported across Pi OS layouts.
fn setup_is_finished() -> bool {
    const MARKERS: &[&str] = &[
        "/sentryusb/SENTRYUSB_SETUP_FINISHED",
        "/boot/firmware/SENTRYUSB_SETUP_FINISHED",
        "/boot/SENTRYUSB_SETUP_FINISHED",
    ];
    MARKERS.iter().any(|p| std::path::Path::new(p).exists())
}

/// Axum middleware for authentication.
pub async fn auth_middleware(
    axum::extract::State(auth): axum::extract::State<AuthState>,
    req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path().to_string();

    // The Home Assistant integration has its own rules: its switch applies
    // with or without a web login, and it is the only place an access key
    // is looked at. Nothing below reads the Authorization header, so a key
    // opens no other route.
    if crate::integration::is_integration_path(&path) {
        return crate::integration::gate(&auth, req, next).await;
    }

    if !auth.auth_required() {
        return next.run(req).await;
    }

    if !path.starts_with("/api/") {
        return next.run(req).await;
    }

    // Loopback is trusted for the Pi's own root services (archiveloop,
    // notification scripts, keep-accessory, the auto-update coordinator).
    // The one loopback client that forwards requests from someone else is
    // the BLE bridge (server/ble/sentryusb-ble.py), so it MUST enforce this
    // login itself: claiming over BLE requires these credentials when they
    // are set, and an unclaimed Pi serves nothing. Anything new that relays
    // remote requests to loopback (a tunnel, a reverse proxy) has to do the
    // same or this bypass becomes an open door.
    if is_loopback(&req) {
        return next.run(req).await;
    }

    // The frontend needs these endpoints before it can choose login or setup.
    const EXEMPT_ALWAYS: &[&str] = &[
        "/api/status",
        "/api/health",
        "/api/setup/status",
        "/api/auth/login",
        "/api/auth/logout",
        "/api/auth/check",
    ];
    if EXEMPT_ALWAYS.contains(&path.as_str()) {
        return next.run(req).await;
    }

    // Setup endpoints are unauthenticated only until provisioning completes.
    // Exempt only the setup log used by the wizard; all other logs stay gated.
    if !setup_is_finished()
        && (path.starts_with("/api/setup/") || path == "/api/logs/setup")
    {
        return next.run(req).await;
    }

    if has_valid_session(&auth, &req) {
        return next.run(req).await;
    }
    unauthorized()
}

/// Login gate for what is served outside `/api`: dashcam clips, the drive
/// files under `/fs`, and the memory page. It is attached to those services
/// themselves rather than matched by path in `auth_middleware`, so no
/// spelling of a URL that reaches them can skip it. Same rules as the API:
/// loopback and a valid session pass.
pub async fn require_login(
    axum::extract::State(auth): axum::extract::State<AuthState>,
    req: Request,
    next: Next,
) -> Response {
    if !auth.auth_required() || is_loopback(&req) || has_valid_session(&auth, &req) {
        return next.run(req).await;
    }
    unauthorized()
}

/// Puts everything `router` serves, its fallback included, behind
/// `require_login`.
pub fn login_gated(auth: AuthState, router: axum::Router) -> axum::Router {
    router.layer(axum::middleware::from_fn_with_state(auth, require_login))
}

/// True for requests from this Pi itself (see the note in `auth_middleware`).
fn is_loopback(req: &Request) -> bool {
    req.extensions()
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        // Canonicalize IPv4-mapped IPv6 on dual-stack listeners.
        .is_some_and(|addr| addr.ip().to_canonical().is_loopback())
}

fn has_valid_session(auth: &AuthState, req: &Request) -> bool {
    let cookie_header = req
        .headers()
        .get("cookie")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    extract_cookie(cookie_header, SESSION_COOKIE_NAME)
        .is_some_and(|token| auth.validate_session(token))
}

fn unauthorized() -> Response {
    let body = serde_json::json!({"error": "Authentication required"});
    let mut response = axum::response::Json(body).into_response();
    *response.status_mut() = StatusCode::UNAUTHORIZED;
    response
}

/// Extract a cookie value from a Cookie header string.
fn extract_cookie<'a>(header: &'a str, name: &str) -> Option<&'a str> {
    for part in header.split(';') {
        let part = part.trim();
        if let Some(value) = part.strip_prefix(name) {
            if let Some(value) = value.strip_prefix('=') {
                return Some(value);
            }
        }
    }
    None
}

/// Constant-time byte comparison.
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut result = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        result |= x ^ y;
    }
    result == 0
}

use axum::Json;
use axum::response::IntoResponse;
use serde::Deserialize;


/// Lock an IP out after five failed logins within five minutes.
const LOGIN_RATE_WINDOW: Duration = Duration::from_secs(5 * 60);
const LOGIN_RATE_MAX_FAILS: usize = 5;

fn login_rate_store() -> &'static std::sync::Mutex<HashMap<String, Vec<std::time::Instant>>> {
    static STORE: std::sync::OnceLock<
        std::sync::Mutex<HashMap<String, Vec<std::time::Instant>>>,
    > = std::sync::OnceLock::new();
    STORE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

fn login_rate_limited(ip: &str) -> bool {
    let mut map = match login_rate_store().lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    let cutoff = std::time::Instant::now().checked_sub(LOGIN_RATE_WINDOW);
    if let Some(times) = map.get_mut(ip) {
        times.retain(|t| cutoff.map(|c| *t > c).unwrap_or(true));
        if times.is_empty() {
            map.remove(ip);
            return false;
        }
        return times.len() >= LOGIN_RATE_MAX_FAILS;
    }
    false
}

fn record_login_failure(ip: &str) {
    let mut map = match login_rate_store().lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    map.entry(ip.to_string())
        .or_default()
        .push(std::time::Instant::now());
}

#[derive(Deserialize)]
pub struct LoginRequest {
    username: String,
    password: String,
}

/// POST /api/auth/login
pub async fn handle_login(
    axum::extract::State(auth): axum::extract::State<AuthState>,
    axum::extract::ConnectInfo(addr): axum::extract::ConnectInfo<std::net::SocketAddr>,
    Json(req): Json<LoginRequest>,
) -> Response {
    if !auth.auth_required() {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "Authentication is not configured"}))).into_response();
    }

    let ip = addr.ip().to_canonical().to_string();
    match auth.check_login(&ip, &req.username, &req.password) {
        Ok(()) => {}
        Err(LoginRefusal::RateLimited) => {
            return (StatusCode::TOO_MANY_REQUESTS, Json(serde_json::json!({ "error": RATE_LIMITED_MESSAGE })))
                .into_response();
        }
        Err(LoginRefusal::WrongCredentials) => {
            return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"error": "Invalid username or password"}))).into_response();
        }
    }

    let token = match auth.create_session() {
        Some(t) => t,
        None => {
            return (StatusCode::INTERNAL_SERVER_ERROR, Json(serde_json::json!({"error": "Failed to create session"}))).into_response();
        }
    };

    let cookie = format!(
        "{}={}; Path=/; HttpOnly; SameSite=Strict; Max-Age={}",
        SESSION_COOKIE_NAME,
        token,
        SESSION_TTL.as_secs()
    );

    let mut response = Json(serde_json::json!({"success": true})).into_response();
    response.headers_mut().insert(
        axum::http::header::SET_COOKIE,
        cookie.parse().unwrap(),
    );
    response
}

/// POST /api/auth/logout
pub async fn handle_logout(
    axum::extract::State(auth): axum::extract::State<AuthState>,
    req: Request,
) -> impl axum::response::IntoResponse {
    let cookie_header = req
        .headers()
        .get("cookie")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    if let Some(token) = extract_cookie(cookie_header, SESSION_COOKIE_NAME) {
        auth.remove_session(token);
    }

    let clear_cookie = format!(
        "{}=; Path=/; HttpOnly; Max-Age=0",
        SESSION_COOKIE_NAME
    );

    let body = serde_json::json!({"success": true});
    let mut response = axum::response::Json(body).into_response();
    response.headers_mut().insert(
        axum::http::header::SET_COOKIE,
        clear_cookie.parse().unwrap(),
    );
    response
}

/// GET /api/auth/check
pub async fn handle_auth_check(
    axum::extract::State(auth): axum::extract::State<AuthState>,
    req: Request,
) -> (StatusCode, Json<serde_json::Value>) {
    let auth_required = auth.auth_required();
    let mut authenticated = !auth_required;

    if auth_required {
        let cookie_header = req
            .headers()
            .get("cookie")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");

        if let Some(token) = extract_cookie(cookie_header, SESSION_COOKIE_NAME) {
            authenticated = auth.validate_session(token);
        }
    }

    (StatusCode::OK, Json(serde_json::json!({
        "authenticated": authenticated,
        "auth_required": auth_required,
    })))
}

#[cfg(test)]
mod media_gate_tests {
    use super::*;
    use axum::body::Body;
    use axum::routing::get;
    use tower::ServiceExt;

    fn auth(username: &str, password: &str) -> AuthState {
        AuthState::for_tests(username, password, true)
    }

    /// Laid out like the real server: a media mount, a gated page outside
    /// /api, and the SPA fallback.
    fn app(auth: &AuthState) -> axum::Router {
        axum::Router::new()
            .nest_service(
                "/TeslaCam",
                login_gated(auth.clone(), axum::Router::new().fallback(|| async { "clip" })),
            )
            .route(
                "/memory",
                get(|| async { "memory" }).layer(axum::middleware::from_fn_with_state(
                    auth.clone(),
                    require_login,
                )),
            )
            .fallback(|| async { "spa" })
    }

    async fn get_body(app: axum::Router, path: &str, cookie: Option<&str>, peer: Option<&str>) -> (StatusCode, String) {
        let mut req = Request::builder().uri(path);
        if let Some(cookie) = cookie {
            req = req.header("cookie", cookie);
        }
        let mut req = req.body(Body::empty()).unwrap();
        if let Some(peer) = peer {
            req.extensions_mut()
                .insert(axum::extract::ConnectInfo::<std::net::SocketAddr>(peer.parse().unwrap()));
        }
        let res = app.oneshot(req).await.unwrap();
        let status = res.status();
        let body = axum::body::to_bytes(res.into_body(), 1 << 20).await.unwrap();
        (status, String::from_utf8_lossy(&body).into_owned())
    }

    const CLIP: &str = "/TeslaCam/SavedClips/2024-01-01_12-00-00/2024-01-01_11-59-00-front.mp4";

    #[test]
    fn sign_ins_survive_a_restart_but_not_a_changed_login() {
        let folder = std::env::temp_dir().join(format!("sentryusb-sessions-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join(".sentryusb-sessions.json");
        let start = |password: &str| {
            let state = AuthState::with_login("scott", password, file.clone(), crate::integration::Access::open());
            state.load_from_disk();
            state
        };

        let token = start("first").create_session().unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        }
        // The same login after a restart: still signed in.
        assert!(start("first").validate_session(&token));
        // A changed password: the saved sign-in is not restored.
        assert!(!start("second").validate_session(&token));
        let _ = std::fs::remove_dir_all(&folder);
    }

    #[tokio::test]
    async fn media_and_memory_need_the_web_login_when_it_is_set() {
        let auth = auth("admin", "secret");
        for path in [CLIP, "/TeslaCam", "/TeslaCam/", "/memory"] {
            let (status, body) = get_body(app(&auth), path, None, None).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{path} served without login: {body}");
            let (status, _) = get_body(app(&auth), path, Some("sentryusb_session=forged"), None).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{path} accepted a forged session");
        }

        let token = auth.create_session().unwrap();
        let cookie = format!("theme=dark; {SESSION_COOKIE_NAME}={token}");
        assert_eq!(get_body(app(&auth), CLIP, Some(&cookie), None).await, (StatusCode::OK, "clip".into()));
        assert_eq!(get_body(app(&auth), "/memory", Some(&cookie), None).await, (StatusCode::OK, "memory".into()));
    }

    #[tokio::test]
    async fn other_spellings_never_reach_the_media() {
        let auth = auth("admin", "secret");
        for path in ["//TeslaCam/x.mp4", "/%54eslaCam/x.mp4", "/teslacam/x.mp4", "/TeslaCam/../TeslaCam/x.mp4"] {
            let (_, body) = get_body(app(&auth), path, None, None).await;
            assert_ne!(body, "clip", "{path} reached the media without login");
        }
    }

    #[tokio::test]
    async fn loopback_and_disabled_login_pass() {
        let auth_on = auth("admin", "secret");
        assert_eq!(get_body(app(&auth_on), CLIP, None, Some("127.0.0.1:5000")).await.0, StatusCode::OK);
        assert_eq!(get_body(app(&auth_on), CLIP, None, Some("[::ffff:127.0.0.1]:5000")).await.0, StatusCode::OK);
        assert_eq!(get_body(app(&auth_on), CLIP, None, Some("192.168.4.2:5000")).await.0, StatusCode::UNAUTHORIZED);

        // Partial credentials disable web login, as for the API.
        for off in [auth("", ""), auth("admin", "")] {
            assert_eq!(get_body(app(&off), CLIP, None, None).await, (StatusCode::OK, "clip".into()));
        }
    }
}
