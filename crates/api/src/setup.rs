//! Setup wizard configuration API.
//!
//! STARTED and FINISHED markers let setup resume completed phases after a
//! required reboot. A final successful phase replaces STARTED with FINISHED.

use std::sync::atomic::{AtomicBool, Ordering};

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use tracing::info;

use crate::router::AppState;

static SETUP_RUNNING: AtomicBool = AtomicBool::new(false);

const SETUP_FINISHED_PATHS: &[&str] = &[
    "/sentryusb/SENTRYUSB_SETUP_FINISHED",
    "/boot/firmware/SENTRYUSB_SETUP_FINISHED",
    "/boot/SENTRYUSB_SETUP_FINISHED",
];

const SETUP_STARTED_PATHS: &[&str] = &[
    "/sentryusb/SENTRYUSB_SETUP_STARTED",
    "/boot/firmware/SENTRYUSB_SETUP_STARTED",
    "/boot/SENTRYUSB_SETUP_STARTED",
];

fn is_setup_finished() -> bool {
    SETUP_FINISHED_PATHS.iter().any(|p| std::path::Path::new(p).exists())
}

/// An unreadable completion marker must not enable a new-install privacy default.
pub(crate) fn setup_finished_checked() -> std::io::Result<bool> {
    for path in SETUP_FINISHED_PATHS {
        if std::path::Path::new(path).try_exists()? { return Ok(true); }
    }
    Ok(false)
}

fn is_setup_started() -> bool {
    SETUP_STARTED_PATHS.iter().any(|p| std::path::Path::new(p).exists())
}

/// Persistent failure state for page reloads and auto-resume decisions.
const SETUP_ERROR_MARKER: &str = "/sentryusb/SENTRYUSB_SETUP_ERROR";

#[derive(Debug, Clone, PartialEq)]
struct SetupFailure {
    /// "config" = user must fix settings (don't auto-retry);
    /// "transient" = network/apt/disk hiccup (safe to auto-retry on boot).
    kind: &'static str,
    message: String,
}

impl SetupFailure {
    /// Classify an `anyhow` error from the setup runner. Config-validation
    /// failures surface as a downcastable `sentryusb_setup::ConfigError`.
    fn from_error(err: &anyhow::Error) -> Self {
        let kind = if err.downcast_ref::<sentryusb_setup::ConfigError>().is_some() {
            "config"
        } else {
            "transient"
        };
        SetupFailure { kind, message: format!("{err:#}") }
    }

    fn to_json(&self) -> serde_json::Value {
        serde_json::json!({ "kind": self.kind, "message": self.message })
    }

    fn parse(s: &str) -> Option<SetupFailure> {
        let v: serde_json::Value = serde_json::from_str(s).ok()?;
        // Unknown kinds remain retryable.
        let kind = if v.get("kind").and_then(|k| k.as_str()) == Some("config") {
            "config"
        } else {
            "transient"
        };
        let message = v
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or_default()
            .to_string();
        Some(SetupFailure { kind, message })
    }
}

/// Resume interrupted or transient failures, but wait for user correction of
/// configuration failures.
fn should_auto_resume(started: bool, finished: bool, failure: Option<&SetupFailure>) -> bool {
    started && !finished && failure.map_or(true, |f| f.kind != "config")
}

fn read_setup_failure() -> Option<SetupFailure> {
    SetupFailure::parse(&std::fs::read_to_string(SETUP_ERROR_MARKER).ok()?)
}

fn write_setup_failure(f: &SetupFailure) {
    let _ = std::process::Command::new("bash")
        .args(["-c", "/root/bin/remountfs_rw"])
        .status();
    let _ = std::fs::write(SETUP_ERROR_MARKER, f.to_json().to_string());
}

fn clear_setup_failure() {
    let _ = std::fs::remove_file(SETUP_ERROR_MARKER);
}

/// Call at server startup to resume an interrupted setup after reboot.
pub fn auto_resume_setup(hub: sentryusb_ws::Hub) {
    let failure = read_setup_failure();
    if should_auto_resume(is_setup_started(), is_setup_finished(), failure.as_ref()) {
        info!("[setup] Detected interrupted setup (STARTED marker present, no FINISHED). Auto-resuming...");
        spawn_setup(hub);
    } else if let Some(f) = failure.filter(|f| f.kind == "config") {
        // Leave configuration failures visible for an explicit retry.
        info!(
            "[setup] Last setup failed on a configuration error ({}). Not auto-resuming; awaiting user fix + retry.",
            f.message
        );
    }
}

/// GET /api/setup/status
pub async fn get_setup_status() -> (StatusCode, Json<serde_json::Value>) {
    let running = SETUP_RUNNING.load(Ordering::Relaxed);
    let finished = match setup_finished_checked() {
        Ok(finished) => finished,
        Err(error) => {
            tracing::warn!("[setup] completion status could not be read: {error}");
            return crate::json_error(StatusCode::INTERNAL_SERVER_ERROR,
                "Setup status could not be read. Try again.");
        }
    };

    // An active retry supersedes the prior failure marker.
    let failure = if running { None } else { read_setup_failure() };

    // A recorded failure makes STARTED terminal until the next retry.
    let effective_running = running || (!finished && is_setup_started() && failure.is_none());

    let mut body = serde_json::json!({
        "setup_finished": finished,
        "setup_running": effective_running,
    });
    // Lets the wizard tell that the final reboot has happened even when it
    // never saw the Pi go offline (a fast reboot can hide behind a request
    // that waits instead of failing).
    if let Some(boot_id) = crate::update::read_boot_id() {
        body["boot_id"] = boot_id.into();
    }
    if let Some(f) = failure {
        body["error"] = f.to_json();
    }

    (StatusCode::OK, Json(body))
}

/// GET /api/setup/config
pub async fn get_setup_config(State(_s): State<AppState>) -> axum::response::Response {
    use axum::response::IntoResponse;
    let config_path = sentryusb_config::find_config_path();
    match sentryusb_config::parse_file(config_path) {
        Ok((active, commented)) => {
            let mut merged = serde_json::Map::new();
            for (k, v) in &commented {
                merged.insert(k.clone(), serde_json::json!({
                    "value": v,
                    "active": false,
                }));
            }
            for (k, v) in &active {
                merged.insert(k.clone(), serde_json::json!({
                    "value": v,
                    "active": true,
                }));
            }
            // Configuration changes only through explicit PUT requests.
            (
                StatusCode::OK,
                [(axum::http::header::CACHE_CONTROL, "private, max-age=30")],
                Json(serde_json::Value::Object(merged)),
            )
                .into_response()
        }
        Err(e) => crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &format!("Failed to read config: {}", e)).into_response(),
    }
}

/// PUT /api/setup/config
pub async fn save_setup_config(
    State(_s): State<AppState>,
    Json(body): Json<std::collections::HashMap<String, String>>,
) -> (StatusCode, Json<serde_json::Value>) {
    let _ = sentryusb_shell::run("mount", &["/", "-o", "remount,rw"]).await;

    // Archive reachability probes consume ARCHIVE_SERVER; derive it for rsync
    // without overwriting an explicit value.
    let body = mirror_archive_server(body);

    let config_path = sentryusb_config::find_config_path();
    match sentryusb_config::write_file(config_path, &body) {
        Ok(()) => crate::json_ok(),
        Err(e) => crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &format!("Failed to write config: {}", e)),
    }
}

/// Derive an rsync reachability host when ARCHIVE_SERVER is empty.
/// Rclone remotes are not hostnames and must not be mirrored.
/// Idempotent: a non-empty incoming ARCHIVE_SERVER wins.
fn mirror_archive_server(
    mut body: std::collections::HashMap<String, String>,
) -> std::collections::HashMap<String, String> {
    let system = body
        .get("ARCHIVE_SYSTEM")
        .map(|s| s.as_str())
        .unwrap_or("");
    let already_set = body
        .get("ARCHIVE_SERVER")
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    if already_set {
        return body;
    }
    if system != "rsync" {
        return body;
    }
    if let Some(v) = body.get("RSYNC_SERVER").cloned() {
        if !v.trim().is_empty() {
            body.insert("ARCHIVE_SERVER".to_string(), v);
        }
    }
    body
}

/// Shared logic: spawn the setup task in the background.
fn spawn_setup(hub: sentryusb_ws::Hub) {
    if SETUP_RUNNING.swap(true, Ordering::SeqCst) {
        info!("[setup] Setup already running, skipping duplicate spawn");
        return;
    }

    tokio::spawn(async move {
        // A new attempt supersedes the prior failure.
        clear_setup_failure();
        hub.broadcast("setup_status", &serde_json::json!({"status": "running"}));
        info!("[setup] Starting native Rust setup");

        let hub_progress = hub.clone();
        let hub_phase = hub.clone();
        let emitter = sentryusb_setup::runner::make_emitter(
            move |msg: &str| {
                hub_progress.broadcast("setup_progress", &serde_json::json!({"message": msg}));
            },
            move |id: &str, label: &str| {
                hub_phase.broadcast("setup_phase", &serde_json::json!({"id": id, "label": label}));
            },
        );

        let result = sentryusb_setup::runner::run_full_setup(emitter).await;

        SETUP_RUNNING.store(false, Ordering::SeqCst);

        match result {
            Ok(()) => {
                hub.broadcast("setup", &serde_json::json!({"status": "complete"}));
            }
            Err(e) => {
                tracing::error!("[setup] Failed: {:#}", e);
                // Persist failure class for reload and auto-resume behavior.
                let failure = SetupFailure::from_error(&e);
                write_setup_failure(&failure);
                // Surface the terminal error in the wizard log as well as journalctl.
                let line = format!("ERROR: setup failed: {:#}", e);
                let stamped = format!(
                    "{} : {}",
                    tokio::process::Command::new("date")
                        .output()
                        .await
                        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                        .unwrap_or_else(|_| "???".to_string()),
                    line,
                );
                if let Ok(mut f) = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open("/sentryusb/sentryusb-setup.log")
                {
                    use std::io::Write;
                    let _ = writeln!(f, "{}", stamped);
                }
                hub.broadcast("setup_progress", &serde_json::json!({"message": stamped}));
                hub.broadcast(
                    "setup",
                    &serde_json::json!({
                        "status": "error",
                        "error": e.to_string(),
                        "kind": failure.kind,
                    }),
                );
            }
        }
    });
}

const SETUP_PHASES_FILE: &str = "/sentryusb/setup-phases.jsonl";

/// GET /api/setup/phases — returns the list of phases that have already been
/// announced during the current (possibly multi-reboot) setup run. The web UI
/// fetches this on mount and on WebSocket reconnect so it can reconstruct the
/// phase list that was built up before the tab connected.
pub async fn get_setup_phases(
    State(_s): State<AppState>,
) -> (StatusCode, Json<serde_json::Value>) {
    let phases = dedup_phases(&std::fs::read_to_string(SETUP_PHASES_FILE).unwrap_or_default());
    (StatusCode::OK, Json(serde_json::json!({ "phases": phases })))
}

/// Deduplicate the append-only, cross-reboot phase ledger by phase ID.
fn dedup_phases(ledger: &str) -> Vec<serde_json::Value> {
    let mut seen = std::collections::HashSet::new();
    ledger
        .lines()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .filter(|p| {
            match p.get("id").and_then(|v| v.as_str()) {
                Some(id) => seen.insert(id.to_string()),
                None => true,
            }
        })
        .collect()
}

/// POST /api/setup/run
pub async fn run_setup(State(s): State<AppState>) -> (StatusCode, Json<serde_json::Value>) {
    if SETUP_RUNNING.load(Ordering::SeqCst) {
        return crate::json_error(StatusCode::CONFLICT, "Setup is already running");
    }

    spawn_setup(s.hub.clone());

    (StatusCode::OK, Json(serde_json::json!({"status": "started"})))
}

// NFS and CIFS probes require their userspace helpers. Install them
// idempotently and broadcast progress during the same request.
async fn ensure_mount_helper(
    hub: &sentryusb_ws::Hub,
    pkg: &str,
    helper_path: &str,
) -> Result<(), String> {
    if std::path::Path::new(helper_path).exists() {
        return Ok(());
    }
    hub.broadcast(
        "archive_test_status",
        &serde_json::json!({ "stage": "installing", "package": pkg }),
    );
    // Wait for concurrent setup package work; bound the shell beyond apt's lock wait.
    sentryusb_shell::run_with_timeout(
        std::time::Duration::from_secs(240),
        "apt-get",
        &[
            "-o", "DPkg::Lock::Timeout=180",
            "install", "-y", "--no-install-recommends", pkg,
        ],
    )
    .await
    .map(|_| ())
    .map_err(|e| format!("{} helper missing and apt-get install failed: {}", pkg, e))
}

/// POST /api/setup/test-archive
///
/// Body: JSON map with keys matching sentryusb.conf entries:
/// `ARCHIVE_SYSTEM` (cifs|rsync|rclone|nfs), plus protocol-specific fields.
/// Performs a mount or connection probe rather than only a ping.
pub async fn test_archive(
    State(s): State<AppState>,
    Json(params): Json<std::collections::HashMap<String, String>>,
) -> (StatusCode, Json<serde_json::Value>) {
    let system = params
        .get("ARCHIVE_SYSTEM")
        .map(|s| s.as_str())
        .unwrap_or("");
    if system.is_empty() || system == "none" {
        return crate::json_error(StatusCode::BAD_REQUEST, "No archive system specified");
    }

    let timeout = std::time::Duration::from_secs(15);
    let tmp_dir = "/tmp/sentryusb-archive-test";

    let test_result: Result<(), String> = match system {
        "cifs" => {
            let server = params.get("ARCHIVE_SERVER").cloned().unwrap_or_default();
            let share = params.get("SHARE_NAME").cloned().unwrap_or_default();
            let user = params.get("SHARE_USER").cloned().unwrap_or_default();
            let pass = params.get("SHARE_PASSWORD").cloned().unwrap_or_default();
            let domain = params.get("SHARE_DOMAIN").cloned().unwrap_or_default();
            let cifs_ver = params.get("CIFS_VERSION").cloned().unwrap_or_default();
            // Slash-only normalizes to empty; reject so the probe matches Apply.
            if server.is_empty()
                || sentryusb_setup::archive::normalize_cifs_share(&share).is_empty()
                || user.is_empty()
                || pass.is_empty()
            {
                return crate::json_error(StatusCode::BAD_REQUEST, "Missing required CIFS fields");
            }
            if let Err(e) = ensure_mount_helper(&s.hub, "cifs-utils", "/sbin/mount.cifs").await {
                return crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e);
            }
            s.hub.broadcast(
                "archive_test_status",
                &serde_json::json!({ "stage": "testing" }),
            );
            let _ = std::fs::create_dir_all(tmp_dir);
            let mut opts = format!("username={},password={},iocharset=utf8", user, pass);
            if !domain.is_empty() {
                opts.push_str(&format!(",domain={}", domain));
            }
            if !cifs_ver.is_empty() {
                opts.push_str(&format!(",vers={}", cifs_ver));
            }
            if sentryusb_config::cifs_noserverino_enabled(&params) {
                opts.push_str(",noserverino");
            }
            let looks_like_path = sentryusb_setup::archive::cifs_share_looks_like_path(&share);
            // Normalize so the probe mounts the same UNC configure_cifs_mount writes.
            let share = sentryusb_setup::archive::normalize_cifs_share(&share);
            let src = format!("//{}/{}", server, share);
            let res = sentryusb_shell::run_with_timeout(
                timeout, "mount", &["-t", "cifs", &src, tmp_dir, "-o", &opts],
            ).await;
            if res.is_ok() {
                let _ = sentryusb_shell::run_with_timeout(
                    std::time::Duration::from_secs(5), "umount", &[tmp_dir],
                ).await;
            }
            let _ = std::fs::remove_dir(tmp_dir);
            res.map(|_| ()).map_err(|e| {
                // Lead with the hint: the UI clamps this message to two lines, so a
                // suffix would be pushed off the end past the mount.cifs(8) stderr.
                if looks_like_path {
                    format!("Share Name looks like a path; enter just the SMB share name, e.g. TeslaCam. {e}")
                } else {
                    e.to_string()
                }
            })
        }
        "rsync" => {
            let server = params.get("RSYNC_SERVER").cloned().unwrap_or_default();
            let user = params.get("RSYNC_USER").cloned().unwrap_or_default();
            let path = params.get("RSYNC_PATH").cloned().unwrap_or_default();
            if server.is_empty() || user.is_empty() || path.is_empty() {
                return crate::json_error(StatusCode::BAD_REQUEST, "Missing required rsync fields");
            }
            // Probe the configured port, not an implicit port 22.
            let port = match sentryusb_config::validate_rsync_ssh_port(&params) {
                Ok(p) => sentryusb_shell::SshPort::new(p),
                Err(e) => return crate::json_error(StatusCode::BAD_REQUEST, &e),
            };
            let target = format!("{}@{}", user, server);
            let mut args: Vec<&str> = vec![
                "-o", "ConnectTimeout=10",
                "-o", "StrictHostKeyChecking=no",
                "-o", "BatchMode=yes",
            ];
            args.extend(port.ssh_args());
            args.extend_from_slice(&[&target, "echo", "ok"]);
            let res = sentryusb_shell::run_with_timeout(timeout, "ssh", &args).await;
            res.map(|_| ()).map_err(|e| e.to_string())
        }
        "rclone" => {
            let drive = params.get("RCLONE_DRIVE").cloned().unwrap_or_default();
            let rpath = params.get("RCLONE_PATH").cloned().unwrap_or_default();
            if drive.is_empty() || rpath.is_empty() {
                return crate::json_error(StatusCode::BAD_REQUEST, "Missing required rclone fields");
            }
            let target = format!("{}:{}", drive, rpath);
            // Probe the same explicit rclone config used by archive jobs.
            let res = sentryusb_shell::run_with_timeout(
                timeout,
                "rclone",
                &["--config", "/root/.config/rclone/rclone.conf", "lsd", &target],
            ).await;
            res.map(|_| ()).map_err(|e| e.to_string())
        }
        "nfs" => {
            let server = params.get("ARCHIVE_SERVER").cloned().unwrap_or_default();
            let export = params.get("SHARE_NAME").cloned().unwrap_or_default();
            if server.is_empty() || export.is_empty() {
                return crate::json_error(StatusCode::BAD_REQUEST, "Missing required NFS fields");
            }
            if let Err(e) = ensure_mount_helper(&s.hub, "nfs-common", "/sbin/mount.nfs").await {
                return crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e);
            }
            s.hub.broadcast(
                "archive_test_status",
                &serde_json::json!({ "stage": "testing" }),
            );
            let _ = std::fs::create_dir_all(tmp_dir);
            let src = format!("{}:{}", server, export);
            // Bound failures; skip NLM and use NFSv3/TCP for NAS compatibility.
            let opts = "nolock,soft,timeo=50,proto=tcp,vers=3";
            let res = sentryusb_shell::run_with_timeout(
                timeout, "mount", &["-t", "nfs", &src, tmp_dir, "-o", opts],
            ).await;
            if res.is_ok() {
                let _ = sentryusb_shell::run_with_timeout(
                    std::time::Duration::from_secs(5), "umount", &[tmp_dir],
                ).await;
            }
            let _ = std::fs::remove_dir(tmp_dir);
            res.map(|_| ()).map_err(|e| e.to_string())
        }
        other => {
            return crate::json_error(
                StatusCode::BAD_REQUEST,
                &format!("Unknown archive system: {}", other),
            );
        }
    };

    match test_result {
        Ok(()) => {
            info!("[setup] Archive test succeeded for {}", system);
            (StatusCode::OK, Json(serde_json::json!({"success": true})))
        }
        Err(mut err_msg) => {
            // Remove the shell helper's stderr prefix for display.
            if let Some(idx) = err_msg.find("stderr: ") {
                err_msg = err_msg[idx + "stderr: ".len()..].to_string();
            }
            tracing::warn!("[setup] Archive test failed for {}: {}", system, err_msg);
            (StatusCode::OK, Json(serde_json::json!({
                "success": false,
                "error": err_msg.trim(),
            })))
        }
    }
}

/// Lists a server's NFS shares; ships in `nfs-common` beside `mount.nfs`.
const SHOWMOUNT: &str = "/usr/sbin/showmount";

/// One share a NAS offers, and whether its client list covers this Pi.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
struct FoundShare {
    path: String,
    clients: String,
    /// `None` when the list names hosts that cannot be judged from here.
    allowed: Option<bool>,
}

/// Check a server address before it reaches a command line. Returns the bare
/// host: `[...]` around an IPv6 address is accepted and removed.
fn validate_share_server(raw: &str) -> Result<&str, &'static str> {
    let server = raw.trim();
    if server.is_empty() {
        return Err("Enter the NFS server address first");
    }
    let allowed = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '[' | ']');
    if server.len() > 253 || server.starts_with('-') || !server.chars().all(allowed) {
        return Err("The NFS server address can only contain letters, numbers, dots, dashes, underscores and colons");
    }
    let host = match server.strip_prefix('[') {
        Some(rest) => rest.strip_suffix(']').unwrap_or(""),
        None => server,
    };
    if host.is_empty() || host.starts_with('-') || host.contains(['[', ']']) {
        return Err("The NFS server address is not valid");
    }
    Ok(host)
}

/// Parse `showmount -e --no-headers` output. Each line is a share path, then
/// whitespace, then a comma-separated client list. Paths can contain spaces
/// and client lists cannot, so the split is on the last whitespace run.
fn parse_share_list(output: &str) -> Vec<(String, String)> {
    output
        .lines()
        .filter_map(|line| {
            let line = line.trim();
            // Share paths are absolute; anything else is a header or noise.
            if !line.starts_with('/') {
                return None;
            }
            Some(match line.rsplit_once(char::is_whitespace) {
                Some((path, clients)) => (path.trim_end().to_string(), clients.to_string()),
                None => (line.to_string(), String::new()),
            })
        })
        .collect()
}

/// Whether one `network/prefix` or `network/netmask` entry contains `ip`.
/// `None` when the entry is not a network range.
fn network_contains(entry: &str, ip: std::net::IpAddr) -> Option<bool> {
    use std::net::IpAddr;
    let (network, mask) = entry.split_once('/')?;
    let network: IpAddr = network.parse().ok()?;
    match (network.to_canonical(), ip.to_canonical()) {
        (IpAddr::V4(network), IpAddr::V4(ip)) => {
            let bits = match mask.parse::<u32>() {
                Ok(0) => 0,
                Ok(prefix) if prefix <= 32 => u32::MAX << (32 - prefix),
                Ok(_) => return None,
                Err(_) => u32::from(mask.parse::<std::net::Ipv4Addr>().ok()?),
            };
            Some(u32::from(network) & bits == u32::from(ip) & bits)
        }
        (IpAddr::V6(network), IpAddr::V6(ip)) => {
            let bits = match mask.parse::<u32>().ok()? {
                0 => 0,
                prefix if prefix <= 128 => u128::MAX << (128 - prefix),
                _ => return None,
            };
            Some(u128::from(network) & bits == u128::from(ip) & bits)
        }
        // A range in the other address family cannot contain this address.
        _ => Some(false),
    }
}

/// Whether a share's client list covers this Pi: `Some(true)` for its exact
/// address, `*`, `(everyone)` or a range containing it; `Some(false)` when
/// every entry is an address or range that leaves it out; `None` when that
/// cannot be told (hostnames, netgroups, or the Pi's address is unknown).
fn clients_allow(clients: &str, pi: Option<std::net::IpAddr>) -> Option<bool> {
    let mut unknown = false;
    let mut judged = false;
    for entry in clients.split(',').map(str::trim).filter(|e| !e.is_empty()) {
        if entry == "*" || entry == "(everyone)" {
            return Some(true);
        }
        let covers = match pi {
            None => None,
            Some(pi) => match entry.parse::<std::net::IpAddr>() {
                Ok(ip) => Some(ip.to_canonical() == pi.to_canonical()),
                Err(_) => network_contains(entry, pi),
            },
        };
        match covers {
            Some(true) => return Some(true),
            Some(false) => judged = true,
            None => unknown = true,
        }
    }
    if unknown || !judged { None } else { Some(false) }
}

/// Judge every share against this Pi's address, then order them: shares the
/// Pi can use first, then undecided ones, and deeper paths before their
/// parents so the most specific folder leads.
fn rank_shares(shares: Vec<(String, String)>, pi: Option<std::net::IpAddr>) -> Vec<FoundShare> {
    let mut found: Vec<FoundShare> = shares
        .into_iter()
        .map(|(path, clients)| {
            let allowed = clients_allow(&clients, pi);
            FoundShare { path, clients, allowed }
        })
        .collect();
    let depth = |path: &str| path.split('/').filter(|part| !part.is_empty()).count();
    found.sort_by(|a, b| {
        let rank = |share: &FoundShare| match share.allowed {
            Some(true) => 0,
            None => 1,
            Some(false) => 2,
        };
        rank(a)
            .cmp(&rank(b))
            .then_with(|| depth(&b.path).cmp(&depth(&a.path)))
            .then_with(|| a.path.cmp(&b.path))
    });
    found
}

/// The address this Pi would use to talk to `host`. Connecting a UDP socket
/// only selects a route and source address; it sends nothing.
async fn local_address_toward(host: &str) -> Option<std::net::IpAddr> {
    use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
    let lookup = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        tokio::net::lookup_host((host, 2049)),
    )
    .await
    .ok()?
    .ok()?;
    let mut targets: Vec<SocketAddr> = lookup.collect();
    // NAS allowed lists are nearly always IPv4, so judge by that when both exist.
    targets.sort_by_key(|addr| !addr.is_ipv4());
    for target in targets {
        let any: SocketAddr = if target.is_ipv4() {
            (Ipv4Addr::UNSPECIFIED, 0).into()
        } else {
            (Ipv6Addr::UNSPECIFIED, 0).into()
        };
        let Ok(socket) = tokio::net::UdpSocket::bind(any).await else { continue };
        if socket.connect(target).await.is_err() {
            continue;
        }
        if let Ok(local) = socket.local_addr() {
            if !local.ip().is_unspecified() {
                return Some(local.ip().to_canonical());
            }
        }
    }
    None
}

/// Error body for a share search that could not produce a list. `reason`
/// lets the wizard tell an unreachable NAS from one that shares nothing.
fn find_shares_error(
    status: StatusCode,
    reason: &str,
    message: &str,
    pi: Option<std::net::IpAddr>,
) -> (StatusCode, Json<serde_json::Value>) {
    (status, Json(serde_json::json!({
        "error": message,
        "reason": reason,
        "pi_address": pi.map(|ip| ip.to_string()),
    })))
}

/// POST /api/setup/find-shares
///
/// Body: JSON map like test-archive, using `ARCHIVE_SYSTEM` (only `nfs`) and
/// `ARCHIVE_SERVER`. Asks the server which folders it shares over NFS version
/// 3, the only version Sentry USB mounts, and reports for each whether its
/// client list covers this Pi.
pub async fn find_shares(
    State(s): State<AppState>,
    Json(params): Json<std::collections::HashMap<String, String>>,
) -> (StatusCode, Json<serde_json::Value>) {
    let system = params
        .get("ARCHIVE_SYSTEM")
        .map(|s| s.as_str())
        .unwrap_or("");
    if system != "nfs" {
        return crate::json_error(StatusCode::BAD_REQUEST, "Finding shares only works for NFS");
    }
    let raw_server = params.get("ARCHIVE_SERVER").map(|s| s.as_str()).unwrap_or("");
    let server = match validate_share_server(raw_server) {
        Ok(server) => server,
        Err(msg) => return crate::json_error(StatusCode::BAD_REQUEST, msg),
    };
    if let Err(e) = ensure_mount_helper(&s.hub, "nfs-common", SHOWMOUNT).await {
        return crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e);
    }

    let pi = local_address_toward(server).await;
    let output = sentryusb_shell::run_with_timeout(
        std::time::Duration::from_secs(10),
        SHOWMOUNT,
        &["-e", "--no-headers", server],
    )
    .await;
    let output = match output {
        Ok(output) => output,
        Err(e) => {
            let detail = e.to_string();
            tracing::warn!("[setup] Finding NFS shares on {} failed: {}", server, detail);
            let message = if detail.contains("Unknown host") {
                format!("Couldn't find {server} on the network. Check the server address.")
            } else {
                format!(
                    "Couldn't reach the NFS service on {server}. Check the address and make sure NFS is turned on in your NAS settings."
                )
            };
            return find_shares_error(StatusCode::BAD_GATEWAY, "unreachable", &message, pi);
        }
    };

    let shares = rank_shares(parse_share_list(&output), pi);
    if shares.is_empty() {
        let message = match pi {
            Some(ip) => format!(
                "Your NAS answered, but it isn't sharing any folders over NFS. Turn on NFS for a folder in your NAS settings and add this address to its allowed list: {ip}"
            ),
            None => "Your NAS answered, but it isn't sharing any folders over NFS. Turn on NFS for a folder in your NAS settings and add this Pi's address to its allowed list.".to_string(),
        };
        return find_shares_error(StatusCode::NOT_FOUND, "no_shares", &message, pi);
    }

    info!("[setup] Found {} NFS share(s) on {}", shares.len(), server);
    (StatusCode::OK, Json(serde_json::json!({
        "shares": shares,
        "pi_address": pi.map(|ip| ip.to_string()),
    })))
}

/// POST /api/setup/preflight
///
/// Body: JSON map of `*_SIZE` keys (CAM_SIZE, MUSIC_SIZE, etc.) as
/// human-readable size strings ("40G", "4GB", "100M").
///
/// Returns whether the proposed sizes will fit on the backingfiles
/// partition with the runtime safety reserve. Used by the wizard to
/// reject Apply before any destructive action runs and direct the
/// user at the snapshot management page when they need to free
/// space.
///
/// On a fresh install where /backingfiles isn't mounted yet, returns
/// `ok: true` with `checked: false` — the actual check will run at
/// setup time and bail with the same message if sizes don't fit.
pub async fn preflight(
    State(_s): State<AppState>,
    Json(body): Json<std::collections::HashMap<String, String>>,
) -> (StatusCode, Json<serde_json::Value>) {
    const SIZE_KEYS: &[&str] = &[
        "CAM_SIZE",
        "MUSIC_SIZE",
        "LIGHTSHOW_SIZE",
        "BOOMBOX_SIZE",
    ];

    let mut requested_kb: u64 = 0;
    let mut breakdown = serde_json::Map::new();
    for key in SIZE_KEYS {
        let raw = body.get(*key).cloned().unwrap_or_default();
        let kb = sentryusb_setup::disk_images::dehumanize(&raw).unwrap_or(0);
        requested_kb = requested_kb.saturating_add(kb);
        breakdown.insert((*key).to_string(), serde_json::json!({
            "raw": raw,
            "kb": kb,
        }));
    }

    // Before partitioning, `/backingfiles` reports root-filesystem capacity.
    if !sentryusb_setup::partition::partitions_exist().await {
        return (StatusCode::OK, Json(serde_json::json!({
            "ok": true,
            "checked": false,
            "reason": "backingfiles partition not created yet (fresh install)",
            "requested_kb": requested_kb,
            "breakdown": breakdown,
        })));
    }

    // A transiently unmounted partition defers validation to setup.
    let df = sentryusb_shell::run(
        "df", &["--output=size,avail", "--block-size=1K", "/backingfiles/"],
    ).await;

    let (total_kb, avail_kb) = match df {
        Ok(out) => {
            let mut total = 0u64;
            let mut avail = 0u64;
            if let Some(line) = out.lines().last() {
                let mut it = line.split_whitespace();
                if let Some(t) = it.next() {
                    total = t.parse().unwrap_or(0);
                }
                if let Some(a) = it.next() {
                    avail = a.parse().unwrap_or(0);
                }
            }
            (total, avail)
        }
        Err(_) => (0, 0),
    };

    if total_kb == 0 {
        return (StatusCode::OK, Json(serde_json::json!({
            "ok": true,
            "checked": false,
            "reason": "backingfiles partition not mounted yet (fresh install)",
            "requested_kb": requested_kb,
            "breakdown": breakdown,
        })));
    }

    // Mirror disk_images::available_space_kb: 10% of total, capped 2-10 GB.
    let ten_pct = total_kb / 10;
    let min_pad = 2 * 1024 * 1024; // 2 GB in KB
    let max_pad = 10 * 1024 * 1024; // 10 GB in KB
    let padding = ten_pct.max(min_pad).min(max_pad);
    let usable_kb = avail_kb.saturating_sub(padding);

    if requested_kb <= usable_kb {
        return (StatusCode::OK, Json(serde_json::json!({
            "ok": true,
            "checked": true,
            "requested_kb": requested_kb,
            "available_kb": usable_kb,
            "padding_kb": padding,
            "breakdown": breakdown,
        })));
    }

    let need_kb = requested_kb - usable_kb;
    let need_gb = (need_kb + 1024 * 1024 - 1) / (1024 * 1024);
    let req_gb = requested_kb / 1024 / 1024;
    let avail_gb = usable_kb / 1024 / 1024;

    (StatusCode::OK, Json(serde_json::json!({
        "ok": false,
        "checked": true,
        "requested_kb": requested_kb,
        "available_kb": usable_kb,
        "padding_kb": padding,
        "need_kb": need_kb,
        "breakdown": breakdown,
        "error": format!(
            "Disk images need {} GB but backingfiles has only {} GB free \
             (after safety reserve). Free at least {} GB by deleting \
             snapshots from the snapshot management page, then re-run setup.",
            req_gb, avail_gb, need_gb,
        ),
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_config_error() {
        let e: anyhow::Error = sentryusb_setup::ConfigError("two providers".into()).into();
        assert_eq!(SetupFailure::from_error(&e).kind, "config");
    }

    #[test]
    fn classifies_transient_error() {
        let e = anyhow::anyhow!("network unreachable");
        assert_eq!(SetupFailure::from_error(&e).kind, "transient");
    }

    #[test]
    fn from_error_keeps_the_message() {
        let e: anyhow::Error = sentryusb_setup::ConfigError("SENTRY_CASE must be 1-3".into()).into();
        assert!(SetupFailure::from_error(&e).message.contains("SENTRY_CASE"));
    }

    #[test]
    fn failure_json_round_trips() {
        let f = SetupFailure { kind: "config", message: "bad \"quoted\" value".into() };
        let parsed = SetupFailure::parse(&f.to_json().to_string()).unwrap();
        assert_eq!(parsed, f);
    }

    #[test]
    fn parse_rejects_garbage() {
        assert!(SetupFailure::parse("not json at all").is_none());
    }

    #[test]
    fn dedup_phases_collapses_repeated_ids_keeping_first() {
        let ledger = concat!(
            r#"{"id":"verify","label":"Verifying configuration"}"#, "\n",
            r#"{"id":"root_shrink","label":"Shrinking root filesystem"}"#, "\n",
            r#"{"id":"root_shrink","label":"Shrinking root partition table"}"#, "\n",
            r#"{"id":"root_shrink","label":"Shrinking root partition table"}"#, "\n",
            r#"{"id":"gadget","label":"USB gadget overlay"}"#, "\n",
        );
        let phases = dedup_phases(ledger);
        assert_eq!(phases.len(), 3);
        assert_eq!(phases[0]["id"], "verify");
        assert_eq!(phases[1]["id"], "root_shrink");
        assert_eq!(phases[1]["label"], "Shrinking root filesystem");
        assert_eq!(phases[2]["id"], "gadget");
    }

    #[test]
    fn dedup_phases_skips_malformed_lines() {
        let phases = dedup_phases("not json\n{\"id\":\"a\",\"label\":\"A\"}\n");
        assert_eq!(phases.len(), 1);
        assert_eq!(phases[0]["id"], "a");
    }

    #[test]
    fn config_failure_blocks_auto_resume() {
        let f = SetupFailure { kind: "config", message: "x".into() };
        assert!(!should_auto_resume(true, false, Some(&f)));
    }

    #[test]
    fn transient_failure_still_auto_resumes() {
        let f = SetupFailure { kind: "transient", message: "x".into() };
        assert!(should_auto_resume(true, false, Some(&f)));
    }

    #[test]
    fn mid_flow_reboot_with_no_failure_resumes() {
        assert!(should_auto_resume(true, false, None));
    }

    #[test]
    fn finished_setup_does_not_resume() {
        assert!(!should_auto_resume(true, true, None));
    }

    #[test]
    fn never_started_does_not_resume() {
        assert!(!should_auto_resume(false, false, None));
    }

    fn ip(s: &str) -> Option<std::net::IpAddr> {
        Some(s.parse().unwrap())
    }

    #[test]
    fn share_server_accepts_hosts_and_addresses() {
        assert_eq!(validate_share_server("192.168.1.10"), Ok("192.168.1.10"));
        assert_eq!(validate_share_server("  nas.local "), Ok("nas.local"));
        assert_eq!(validate_share_server("my_nas-2"), Ok("my_nas-2"));
        assert_eq!(validate_share_server("fd00::10"), Ok("fd00::10"));
        assert_eq!(validate_share_server("[fd00::10]"), Ok("fd00::10"));
        assert_eq!(validate_share_server(&"a".repeat(253)).map(str::len), Ok(253));
    }

    #[test]
    fn share_server_rejects_anything_a_command_could_misread() {
        for bad in [
            "", "   ", "-e", "--help", "[-e]", "nas local", "nas;reboot", "$(reboot)", "`id`",
            "nas/share", "nas|cat", "nas&", "nas\n-e", "user@nas", "nas%eth0", "näs", "[]",
            "[fd00::10", "fd00::10]", "[[fd00::10]]", "a[b]",
        ] {
            assert!(validate_share_server(bad).is_err(), "{bad:?} must be rejected");
        }
        assert!(validate_share_server(&"a".repeat(254)).is_err());
    }

    #[test]
    fn parses_the_share_list_a_unifi_nas_returned() {
        let output = "/var/nfs/shared/USB 192.168.1.39\n/var/nfs/shared     192.168.1.39\n";
        assert_eq!(
            parse_share_list(output),
            vec![
                ("/var/nfs/shared/USB".to_string(), "192.168.1.39".to_string()),
                ("/var/nfs/shared".to_string(), "192.168.1.39".to_string()),
            ]
        );
    }

    #[test]
    fn share_paths_keep_their_spaces() {
        let output = concat!(
            "/volume1/Tesla Cam Backups 192.168.1.0/24,10.0.0.5\n",
            "/volume1/My  Files         (everyone)\n",
            "/mnt/user/dashcam\t*\n",
            "/export/noclients\n",
        );
        assert_eq!(
            parse_share_list(output),
            vec![
                ("/volume1/Tesla Cam Backups".to_string(), "192.168.1.0/24,10.0.0.5".to_string()),
                ("/volume1/My  Files".to_string(), "(everyone)".to_string()),
                ("/mnt/user/dashcam".to_string(), "*".to_string()),
                ("/export/noclients".to_string(), String::new()),
            ]
        );
    }

    #[test]
    fn share_list_skips_headers_and_blank_lines() {
        assert!(parse_share_list("").is_empty());
        assert!(parse_share_list("\n   \n").is_empty());
        let output = "Export list for nas.local:\n\n/srv/cam *\r\n";
        assert_eq!(parse_share_list(output), vec![("/srv/cam".to_string(), "*".to_string())]);
    }

    #[test]
    fn open_shares_allow_any_pi() {
        assert_eq!(clients_allow("*", ip("192.168.1.39")), Some(true));
        assert_eq!(clients_allow("(everyone)", ip("192.168.1.39")), Some(true));
        // Open shares need no address to judge.
        assert_eq!(clients_allow("*", None), Some(true));
        assert_eq!(clients_allow("10.0.0.5,*", None), Some(true));
    }

    #[test]
    fn exact_addresses_decide_yes_or_no() {
        assert_eq!(clients_allow("192.168.1.39", ip("192.168.1.39")), Some(true));
        assert_eq!(clients_allow("192.168.1.40", ip("192.168.1.39")), Some(false));
        assert_eq!(clients_allow("192.168.1.40,192.168.1.39", ip("192.168.1.39")), Some(true));
        assert_eq!(clients_allow("192.168.1.40, 192.168.1.41", ip("192.168.1.39")), Some(false));
        assert_eq!(clients_allow("fd00::39", ip("fd00::39")), Some(true));
        assert_eq!(clients_allow("fd00::40", ip("192.168.1.39")), Some(false));
        assert_eq!(clients_allow("::ffff:192.168.1.39", ip("192.168.1.39")), Some(true));
    }

    #[test]
    fn ranges_decide_by_containment() {
        let pi = ip("192.168.1.39");
        assert_eq!(clients_allow("192.168.1.0/24", pi), Some(true));
        assert_eq!(clients_allow("192.168.1.0/255.255.255.0", pi), Some(true));
        assert_eq!(clients_allow("192.168.1.32/29", pi), Some(true));
        assert_eq!(clients_allow("192.168.1.40/29", pi), Some(false));
        assert_eq!(clients_allow("192.168.2.0/24", pi), Some(false));
        assert_eq!(clients_allow("192.168.2.0/255.255.255.0", pi), Some(false));
        assert_eq!(clients_allow("192.168.1.39/32", pi), Some(true));
        assert_eq!(clients_allow("0.0.0.0/0", pi), Some(true));
        assert_eq!(clients_allow("10.0.0.0/8,192.168.0.0/16", pi), Some(true));
        assert_eq!(clients_allow("fd00::/64", pi), Some(false));
        assert_eq!(clients_allow("fd00::/64", ip("fd00::39")), Some(true));
        assert_eq!(clients_allow("fd00:1::/64", ip("fd00::39")), Some(false));
        assert_eq!(clients_allow("::/0", ip("fd00::39")), Some(true));
    }

    #[test]
    fn entries_that_cannot_be_judged_are_unknown_not_no() {
        let pi = ip("192.168.1.39");
        assert_eq!(clients_allow("sentryusb.local", pi), None);
        assert_eq!(clients_allow("*.example.com", pi), None);
        assert_eq!(clients_allow("@trusted", pi), None);
        assert_eq!(clients_allow("192.168.1.0/33", pi), None);
        assert_eq!(clients_allow("192.168.1.0/abc", pi), None);
        assert_eq!(clients_allow("fd00::/129", ip("fd00::39")), None);
        assert_eq!(clients_allow("", pi), None);
        // A named host may be this Pi even though the address beside it is not.
        assert_eq!(clients_allow("192.168.1.40,sentryusb.local", pi), None);
        // A match still wins over an entry that cannot be judged.
        assert_eq!(clients_allow("sentryusb.local,192.168.1.39", pi), Some(true));
        // Without the Pi's address, addresses and ranges cannot be judged.
        assert_eq!(clients_allow("192.168.1.39", None), None);
        assert_eq!(clients_allow("192.168.1.0/24", None), None);
    }

    #[test]
    fn shares_this_pi_can_use_come_first_and_deeper_paths_lead() {
        let shares = parse_share_list(concat!(
            "/var/nfs/shared      192.168.1.39\n",
            "/var/nfs/other/deep  192.168.1.50\n",
            "/var/nfs/named       nas-client.local\n",
            "/var/nfs/shared/USB  192.168.1.39\n",
            "/var/nfs/apple       192.168.1.0/24\n",
        ));
        let ranked = rank_shares(shares, ip("192.168.1.39"));
        let order: Vec<(&str, Option<bool>)> =
            ranked.iter().map(|s| (s.path.as_str(), s.allowed)).collect();
        assert_eq!(
            order,
            vec![
                ("/var/nfs/shared/USB", Some(true)),
                ("/var/nfs/apple", Some(true)),
                ("/var/nfs/shared", Some(true)),
                ("/var/nfs/named", None),
                ("/var/nfs/other/deep", Some(false)),
            ]
        );
    }

    #[test]
    fn found_shares_serialize_to_the_wizard_shape() {
        let ranked = rank_shares(
            parse_share_list("/a 192.168.1.39\n/b host.local\n/c 10.0.0.1\n"),
            ip("192.168.1.39"),
        );
        assert_eq!(
            serde_json::to_value(&ranked).unwrap(),
            serde_json::json!([
                { "path": "/a", "clients": "192.168.1.39", "allowed": true },
                { "path": "/b", "clients": "host.local", "allowed": null },
                { "path": "/c", "clients": "10.0.0.1", "allowed": false },
            ])
        );
    }

    #[test]
    fn find_shares_error_names_its_reason_and_the_pi() {
        let (status, Json(body)) = find_shares_error(
            StatusCode::BAD_GATEWAY, "unreachable", "Couldn't reach it", ip("192.168.1.39"),
        );
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert_eq!(body, serde_json::json!({
            "error": "Couldn't reach it", "reason": "unreachable", "pi_address": "192.168.1.39",
        }));
        let (_, Json(body)) = find_shares_error(StatusCode::NOT_FOUND, "no_shares", "Nothing", None);
        assert_eq!(body["pi_address"], serde_json::Value::Null);
    }

    #[tokio::test]
    async fn local_address_is_found_without_a_network_round_trip() {
        // Loopback always routes; the socket is connected but never written to.
        assert_eq!(local_address_toward("127.0.0.1").await, ip("127.0.0.1"));
    }
}
