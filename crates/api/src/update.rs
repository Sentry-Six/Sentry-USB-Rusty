//! OTA update: check for updates, run update, version info.

use std::collections::HashMap;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};

use axum::Json;
use axum::extract::{Query, State};
use axum::http::StatusCode;

use crate::router::AppState;
use crate::status::get_sbc_model;

/// Persists the last update check for `get_update_status`.
const UPDATE_CHECK_CACHE: &str = "/tmp/sentryusb-update-check.json";

static UPDATE_RUNNING: AtomicBool = AtomicBool::new(false);

pub(crate) struct UpdateGuard {
    _lock: sentryusb_drives::archive_mount_lock::ArchiveMountGuard,
}
impl Drop for UpdateGuard {
    fn drop(&mut self) { UPDATE_RUNNING.store(false, Ordering::SeqCst); }
}
pub(crate) async fn acquire_update() -> anyhow::Result<UpdateGuard> {
    if UPDATE_RUNNING.swap(true, Ordering::SeqCst) { anyhow::bail!("Update already in progress"); }
    let result = tokio::task::spawn_blocking(|| sentryusb_drives::archive_mount_lock::acquire_path(
        std::path::Path::new("/tmp/sentryusb-update.lock"), std::time::Duration::ZERO)).await;
    match result {
        Ok(Ok(lock)) => Ok(UpdateGuard { _lock: lock }),
        _ => { UPDATE_RUNNING.store(false, Ordering::SeqCst); anyhow::bail!("Update already in progress or lock unavailable") }
    }
}

/// True while a manual or automatic install holds the update lock.
pub(crate) fn update_running() -> bool {
    UPDATE_RUNNING.load(Ordering::SeqCst)
}

/// Keep fixed to preserve pseudonymous fingerprint continuity.
const TELEMETRY_SALT: &str = "SENTRYUSB_2026_PROD";

/// Cached hardware identity; installation IDs would double-count reinstalls.
pub(crate) fn get_fingerprint() -> &'static str {
    static CACHED: OnceLock<String> = OnceLock::new();
    CACHED.get_or_init(|| {
        let device_tree: Vec<_> = ["/sys/firmware/devicetree/base/serial-number", "/proc/device-tree/serial-number"]
            .iter().filter_map(|path| std::fs::read_to_string(path).ok()).collect();
        let cpuinfo = std::fs::read_to_string("/proc/cpuinfo").unwrap_or_default();
        let serial = hardware_serial(device_tree.iter().map(String::as_str), &cpuinfo);
        match serial {
            Some(serial) => hash_serial(&serial),
            None => {
                tracing::warn!("[device-report] no stable hardware serial; device analytics skipped");
                String::new()
            }
        }
    }).as_str()
}

fn hardware_serial<'a>(device_tree: impl IntoIterator<Item = &'a str>, cpuinfo: &'a str) -> Option<String> {
    let cpu_serial = cpuinfo.lines().filter_map(|line| {
        let (key, value) = line.split_once(':')?;
        (key.trim() == "Serial").then_some(value)
    });
    device_tree.into_iter().chain(cpu_serial).map(|value| value.trim_matches(|c: char| c == '\0' || c.is_whitespace()))
        .find(|value| {
            let digits = value.strip_prefix("0x").or_else(|| value.strip_prefix("0X")).unwrap_or(value);
            !value.is_empty() && !digits.chars().all(|c| c == '0')
                && !value.eq_ignore_ascii_case("unknown") && value.len() <= 128
                && value.chars().all(|c| c.is_ascii_alphanumeric())
        })
        .map(str::to_owned)
}

fn hash_serial(serial: &str) -> String {
    use ring::digest::{SHA256, digest};
    hex::encode(digest(&SHA256, format!("{}{}", serial, TELEMETRY_SALT).as_bytes()).as_ref())
}

/// GET /api/system/check-internet
pub async fn check_internet(State(_s): State<AppState>) -> (StatusCode, Json<serde_json::Value>) {
    use futures_util::future::select_ok;
    use std::time::Duration;
    use tokio::net::TcpStream;

    // Race HTTPS probes because some Pi-hole networks block direct DNS probes.
    let t = Duration::from_secs(2);
    let probes: Vec<std::pin::Pin<Box<dyn std::future::Future<Output = anyhow::Result<()>> + Send>>> = vec![
        Box::pin(async move {
            tokio::time::timeout(t, TcpStream::connect("8.8.8.8:443")).await
                .map_err(|_| anyhow::anyhow!("timeout"))?.map_err(anyhow::Error::from)?;
            Ok(())
        }),
        Box::pin(async move {
            tokio::time::timeout(t, TcpStream::connect("1.1.1.1:443")).await
                .map_err(|_| anyhow::anyhow!("timeout"))?.map_err(anyhow::Error::from)?;
            Ok(())
        }),
    ];
    let connected = select_ok(probes).await.is_ok();
    (StatusCode::OK, Json(serde_json::json!({"connected": connected})))
}

/// Where an install gets its files.
pub(crate) enum Origin {
    /// A GitHub release; `None` installs the latest.
    Release(Option<String>),
    /// An update zip uploaded through Settings (`update_file.rs`).
    File(crate::update_file::Staged),
}

/// Starts an OTA update. An optional `{"version":"vX.Y.Z"}` body selects a
/// release; an empty body installs the latest release.
pub async fn run_update(
    State(s): State<AppState>,
    body: String,
) -> (StatusCode, Json<serde_json::Value>) {
    // The client omits the body when installing the latest release.
    let target_version: Option<String> = if body.trim().is_empty() {
        None
    } else {
        serde_json::from_str::<serde_json::Value>(&body)
            .ok()
            .and_then(|v| v.get("version").and_then(|s| s.as_str()).map(String::from))
            .filter(|s| !s.is_empty())
    };
    start_install(&s.hub, Origin::Release(target_version)).await
}

/// Takes the update lock and installs from `origin` in the background,
/// reporting on the `update_status` topic and rebooting when it is done.
/// Shared by the GitHub update and the install from an uploaded file.
pub(crate) async fn start_install(
    hub: &sentryusb_ws::Hub,
    origin: Origin,
) -> (StatusCode, Json<serde_json::Value>) {
    let guard = match acquire_update().await {
        Ok(guard) => guard,
        Err(e) => return crate::json_error(StatusCode::CONFLICT, &e.to_string()),
    };
    match crate::update_attempt::load(&crate::update_attempt::current_path()) {
        Ok(Some(a)) if !a.terminal() => return crate::json_error(StatusCode::CONFLICT, "Previous automatic update is being verified at startup"),
        Err(_) => {
            if let Err(e) = crate::update_attempt::preserve_before_manual_repair(&crate::update_attempt::current_path()) {
                return crate::json_error(StatusCode::CONFLICT, &format!("Cannot preserve update recovery record before manual repair: {e}"));
            }
            tracing::warn!("Preserved unreadable automatic-update receipt; explicit manual repair may proceed");
        },
        _ => {},
    }

    let hub = hub.clone();
    tokio::spawn(async move {
        let _guard = guard;
        hub.broadcast("update_status", serde_json::json!({"status": "running"}));

        let result = self_update(&hub, &origin).await;

        match result {
            Ok(msg) => {
                // A successful explicit manual update supersedes a failed
                // automatic attempt; its outcome queue remains independent.
                if let Err(e) = crate::update_attempt::clear_after_manual_repair(&crate::update_attempt::current_path()) {
                    hub.broadcast("update_status", serde_json::json!({"status":"error", "error":format!("Installed files but could not clear superseded recovery state: {e}")}));
                    return;
                }
                // The upload is installed; what the startup migration needs
                // from it is already beside the programs.
                if let Origin::File(staged) = &origin {
                    staged.discard();
                }
                hub.broadcast("update_status", serde_json::json!({
                    "status": "complete",
                    "output": msg
                }));

                // Allow each WebSocket status to reach the client before rebooting.
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                hub.broadcast("update_status", serde_json::json!({
                    "status": "restarting",
                    "message": "Restarting Pi to apply update…"
                }));
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;

                match sentryusb_shell::run("reboot", &[]).await {
                    Ok(_) => {
                        let e = await_reboot().await;
                        hub.broadcast("update_status", serde_json::json!({"status":"error", "error":e.to_string()}));
                    }
                    Err(e) => hub.broadcast("update_status", serde_json::json!({"status":"error", "error":e.to_string()})),
                }
            }
            Err(e) => hub.broadcast("update_status", serde_json::json!({
                "status": "error",
                "error": e.to_string()
            })),
        }
    });

    (StatusCode::OK, Json(serde_json::json!({"status": "started"})))
}

/// Returns only if a requested reboot never got under way. Shutdown can stop
/// this server long after the deadline (its graceful drain waits on open
/// connections), so a system still stopping is progressing, not failed.
pub(crate) async fn await_reboot() -> anyhow::Error {
    await_reboot_with(std::time::Duration::from_secs(90), std::time::Duration::from_secs(5), system_stopping).await
}

async fn await_reboot_with<F: std::future::Future<Output = bool>>(
    deadline: std::time::Duration, poll: std::time::Duration, mut stopping: impl FnMut() -> F,
) -> anyhow::Error {
    tokio::time::sleep(deadline).await;
    while stopping().await { tokio::time::sleep(poll).await; }
    anyhow::anyhow!("Device did not reboot after update")
}

async fn system_stopping() -> bool {
    // is-system-running exits non-zero for every state except "running".
    let probe = tokio::process::Command::new("systemctl").arg("is-system-running").kill_on_drop(true).output();
    matches!(tokio::time::timeout(std::time::Duration::from_secs(10), probe).await,
        Ok(Ok(out)) if String::from_utf8_lossy(&out.stdout).trim() == "stopping")
}

/// Default OTA source.
const DEFAULT_UPDATE_OWNER: &str = "Sentry-Six";
const DEFAULT_UPDATE_REPO_NAME: &str = "Sentry-USB-Rusty";

/// Resolves the configured owner while keeping the release repository name fixed.
pub(crate) fn update_repo() -> String {
    let path = sentryusb_config::find_config_path();
    let (active, _commented) = sentryusb_config::parse_file(path).unwrap_or_default();
    let owner = active
        .get("REPO")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_UPDATE_OWNER);
    format!("{}/{}", owner, DEFAULT_UPDATE_REPO_NAME)
}

/// Detects the release suffix selected by the boot picker or equivalent live
/// CPU rules. Userspace architecture takes precedence over kernel architecture.
pub(crate) async fn detect_release_suffix() -> anyhow::Result<String> {
    // Older pickers recorded fallback names, so accept only release suffixes.
    const KNOWN_SUFFIXES: &[&str] = &[
        "linux-arm64-a53",
        "linux-arm64-a72",
        "linux-arm64-a76",
        "linux-armv7",
        "linux-amd64",
    ];
    if let Ok(s) = std::fs::read_to_string("/opt/sentryusb/active-variant") {
        let trimmed = s.trim();
        if KNOWN_SUFFIXES.contains(&trimmed) {
            return Ok(trimmed.to_string());
        }
        if !trimmed.is_empty() {
            tracing::warn!(
                "active-variant contains {:?} (not a release suffix) — \
                 ignoring it and re-detecting from CPU",
                trimmed
            );
        }
    }

    // dpkg reflects userspace on systems with a 64-bit kernel and 32-bit rootfs.
    let family = if let Ok(out) = sentryusb_shell::run("dpkg", &["--print-architecture"]).await {
        match out.trim() {
            "arm64" => "aarch64",
            "armhf" => return Ok("linux-armv7".to_string()),
            "armel" => anyhow::bail!(
                "armv6 (armel / Pi Zero W / Pi 1) is no longer supported — \
                 SentryUSB requires Pi Zero 2 W or newer"
            ),
            "amd64" => return Ok("linux-amd64".to_string()),
            other => anyhow::bail!("unsupported userspace architecture: {}", other),
        }
    } else {
        let arch = sentryusb_shell::run("uname", &["-m"]).await?;
        match arch.trim() {
            "aarch64" => "aarch64",
            "armv7l" => return Ok("linux-armv7".to_string()),
            "armv6l" => anyhow::bail!(
                "armv6 (Pi Zero W / Pi 1) is no longer supported — \
                 SentryUSB requires Pi Zero 2 W or newer"
            ),
            "x86_64" => return Ok("linux-amd64".to_string()),
            other => anyhow::bail!("unsupported architecture: {}", other),
        }
    };

    // Mirror the boot picker's aarch64 rules on pre-picker installations.
    debug_assert_eq!(family, "aarch64");
    if let Ok(cpuinfo) = std::fs::read_to_string("/proc/cpuinfo") {
        // The a76 build requires both LSE atomics and the crypto extension.
        let has_hwcap = |cap: &str| {
            cpuinfo.lines().any(|line| {
                line.starts_with("Features")
                    && line.split_whitespace().any(|w| w == cap)
            })
        };
        if has_hwcap("atomics") && has_hwcap("aes") {
            return Ok("linux-arm64-a76".to_string());
        }
        // 0xD08 = Cortex-A72 (Pi 4 / RK3399 perf cluster).
        for line in cpuinfo.lines() {
            let trimmed = line.trim_start();
            if trimmed.starts_with("CPU part") {
                let part = trimmed.split(':').nth(1).unwrap_or("").trim().to_ascii_lowercase();
                if part == "0xd08" {
                    return Ok("linux-arm64-a72".to_string());
                }
            }
        }
    }
    // Default for aarch64: Cortex-A53 (Pi 3, Pi Zero 2 W, Allwinner H618).
    Ok("linux-arm64-a53".to_string())
}

/// Streams a release file to staging and broadcasts advisory download progress.
async fn download_with_progress(
    hub: &sentryusb_ws::Hub,
    source: &crate::release_download::Source,
    dest: &str,
) -> Result<(), crate::release_download::FetchError> {
    let notify = |message: &str| {
        hub.broadcast(
            "update_status",
            serde_json::json!({"status": "downloading", "message": message, "percent": null}),
        );
    };
    let mut last_percent: i64 = -1;
    let mut last_emit = std::time::Instant::now();
    // CDN responses may omit Content-Length; the UI then uses indeterminate progress.
    let mut progress = |done: u64, total: Option<u64>| {
        let percent = total.map(|t| ((done as f64 / t as f64) * 100.0) as i64);
        let emit = match percent {
            Some(p) => p != last_percent,
            None => last_emit.elapsed() >= std::time::Duration::from_millis(500),
        };
        if emit {
            if let Some(p) = percent {
                last_percent = p;
            }
            last_emit = std::time::Instant::now();
            hub.broadcast(
                "update_status",
                serde_json::json!({
                    "status": "downloading",
                    "message": if source.is_local() { "Unpacking update…" } else { "Downloading update…" },
                    "percent": percent,
                    "bytes_done": done,
                    "bytes_total": total,
                }),
            );
        }
    };
    crate::release_download::download(source, std::path::Path::new(dest), &notify, &mut progress).await
}

/// Downloads an optional companion binary. `Ok(false)` means the release
/// doesn't include it; `Err` is a warning for the update summary, because a
/// failed download leaves the old companion beside the new main binary.
async fn fetch_optional(
    source: Option<crate::release_download::Source>,
    name: &str,
    dest: &str,
    notify: &(dyn Fn(&str) + Sync),
) -> Result<bool, String> {
    use crate::release_download::FetchError;
    let Some(source) = source else { return Ok(false) };
    match crate::release_download::download(&source, std::path::Path::new(dest), notify, &mut |_, _| {}).await {
        Ok(()) => Ok(true),
        Err(FetchError::NotFound) => Ok(false),
        Err(e) => Err(format!(
            "{name} wasn't updated and still runs the previous version: {}",
            e.sentence()
        )),
    }
}

/// The directories an install writes to. Tests point them at a temporary
/// directory; `live` is false there, which leaves the root mount and
/// systemd alone.
struct Layout {
    /// `/opt/sentryusb`: the programs, the version file and update staging.
    opt: std::path::PathBuf,
    /// `/root/bin`: the links to the companion programs.
    root_bin: std::path::PathBuf,
    /// `/usr/local/bin`: the runtime-patches helper.
    local_bin: std::path::PathBuf,
    live: bool,
}

impl Layout {
    fn system() -> Layout {
        Layout {
            opt: "/opt/sentryusb".into(),
            root_bin: "/root/bin".into(),
            local_bin: "/usr/local/bin".into(),
            live: true,
        }
    }

    fn opt(&self, name: &str) -> String {
        self.opt.join(name).to_string_lossy().into_owned()
    }
}

/// The files of one install: a GitHub release, or an uploaded update zip.
enum Files<'a> {
    GitHub {
        repo: String,
        /// `None` when the listing was unavailable and release links are used.
        release: Option<crate::release_download::Release>,
        tag: Option<String>,
    },
    Zip(&'a crate::update_file::Staged),
}

impl Files<'_> {
    /// Where to get `name`, or `None` when this install doesn't include it.
    fn source(&self, name: &str) -> Option<crate::release_download::Source> {
        use crate::release_download::Source;
        match self {
            Files::GitHub { repo, release: Some(r), .. } => r.source(repo, name),
            Files::GitHub { repo, release: None, tag } => Some(Source::release_link(repo, tag.as_deref(), name)),
            Files::Zip(staged) => staged.source(name),
        }
    }

    /// The version this install records, when it is known up front.
    fn tag(&self) -> Option<String> {
        match self {
            Files::GitHub { tag, .. } => tag.clone(),
            Files::Zip(staged) => Some(staged.version().to_string()),
        }
    }
}

async fn self_update(hub: &sentryusb_ws::Hub, origin: &Origin) -> anyhow::Result<String> {
    hub.broadcast(
        "update_status",
        serde_json::json!({"status": "checking", "message": match origin {
            Origin::Release(_) => "Checking release…",
            Origin::File(_) => "Checking update file…",
        }}),
    );
    let suffix = detect_release_suffix().await?;
    install(hub, origin, &suffix, &Layout::system()).await
}

/// Installs the build for `suffix` from `origin`: stages each program beside
/// its destination, checks the main one runs, swaps it in, refreshes the
/// scripts and records the version. The caller reboots.
async fn install(
    hub: &sentryusb_ws::Hub,
    origin: &Origin,
    suffix: &str,
    layout: &Layout,
) -> anyhow::Result<String> {
    use crate::release_download::{self as rd, FetchError};

    let checking = |message: &str| {
        hub.broadcast("update_status", serde_json::json!({"status": "checking", "message": message}));
    };

    let files = match origin {
        Origin::Release(target_version) => {
            let repo = update_repo();
            // The release listing pins every file to one tag (even for "latest"),
            // says which files the release has, and supplies the API download links
            // tried when GitHub's release links fail. A requested version supports
            // both prerelease installs and stable reverts.
            let release = match rd::lookup_release(&repo, target_version.as_deref(), &checking).await {
                Ok(r) => Some(r),
                Err(FetchError::NotFound) => anyhow::bail!(match target_version {
                    Some(v) => format!("GitHub has no release {v}. Check for updates again to see the current releases."),
                    None => "GitHub has no published release to update to.".to_string(),
                }),
                Err(e) => {
                    // The plain release links may still work.
                    tracing::warn!("update: release listing unavailable ({}); using release links", e.reason());
                    None
                }
            };
            let tag = release.as_ref().map(|r| r.tag.clone()).or_else(|| target_version.clone());
            Files::GitHub { repo, release, tag }
        }
        Origin::File(staged) => Files::Zip(staged),
    };
    let file_tag = files.tag();
    let source_for = |name: &str| files.source(name);
    let from_file = matches!(files, Files::Zip(_));

    const UNCHANGED: &str = "Your installed version wasn't changed.";
    let main_name = format!("sentryusb-{suffix}");
    let missing_build = || {
        let release = match (&files, &file_tag) {
            (Files::Zip(_), _) => "This update file".to_string(),
            (_, Some(t)) => format!("Release {t}"),
            (_, None) => "The latest release".to_string(),
        };
        anyhow::anyhow!("{release} doesn't include a build for this board ({main_name}). {UNCHANGED}")
    };
    let main = source_for(&main_name).ok_or_else(missing_build)?;
    // Fail before remounting anything if GitHub can't serve the binary, or
    // the uploaded file is gone.
    match rd::probe(&main, &checking).await {
        Ok(()) => {}
        Err(FetchError::NotFound) => return Err(missing_build()),
        Err(e) if from_file => anyhow::bail!("Couldn't read the update file. {} {UNCHANGED}", e.sentence()),
        Err(e) => anyhow::bail!("Couldn't reach the update on GitHub. {} {UNCHANGED}", e.sentence()),
    }

    // Try overlay-aware, standard, and legacy remount forms for supported images.
    hub.broadcast(
        "update_status",
        serde_json::json!({"status": "remounting", "message": "Preparing filesystem…"}),
    );
    // Writable until this function returns, whether it installed or failed.
    let rw = layout.live.then(sentryusb_config::rootfs::WritableRoot::acquire);
    if rw.as_ref().is_some_and(|rw| !rw.is_held()) {
        anyhow::bail!("Couldn't make the filesystem writable for the update. {UNCHANGED}");
    }

    // Same-filesystem staging makes the final rename atomic across power loss.
    let opt_dir = layout.opt.to_string_lossy().into_owned();
    let root_bin = layout.root_bin.to_string_lossy().into_owned();
    sentryusb_shell::run("mkdir", &["-p", &opt_dir]).await?;
    let tmp = layout.opt(".sentryusb-update.new");
    let tmp = tmp.as_str();
    download_with_progress(hub, &main, tmp).await.map_err(|e| {
        let what = if from_file { "Couldn't unpack the update file." } else { "Couldn't download the update." };
        anyhow::anyhow!("{what} {} {UNCHANGED}", e.sentence())
    })?;

    hub.broadcast(
        "update_status",
        serde_json::json!({"status": "installing", "message": "Installing update…"}),
    );
    sentryusb_shell::run("chmod", &["+x", tmp]).await?;
    // Check the staged executable before replacing the working binary.
    let target_help = sentryusb_shell::run_with_timeout(
        std::time::Duration::from_secs(15), tmp, &["--help"],
    ).await?;

    // A release's startup migration downloads the source of its tag from
    // GitHub. A build installed from a file has no tag there, so the zip
    // carries that source and it is kept beside the programs until the
    // migration has used it. Staged before the swap: without it the new
    // program would start with nothing to migrate from.
    let kept_source_tmp = layout.opt(".update-file-source.new");
    if let Files::Zip(staged) = &files {
        let staging = async {
            let source = staged
                .source(crate::update_file::SOURCE_ENTRY)
                .ok_or_else(|| FetchError::Upload("the update file has no source.tar.gz".into()))?;
            rd::download(&source, std::path::Path::new(&kept_source_tmp), &|_| {}, &mut |_, _| {}).await
        };
        if let Err(e) = staging.await {
            let _ = std::fs::remove_file(tmp);
            anyhow::bail!("Couldn't unpack the update file. {} {UNCHANGED}", e.sentence());
        }
    }

    // Preserve the picker's multi-binary layout:
    //   /opt/sentryusb/sentryusb-{suffix}            ← we write here
    //   /opt/sentryusb/sentryusb-current → ↑         ← picker symlink
    //   /opt/sentryusb/sentryusb         → -current  ← back-compat symlink
    //
    // Pre-multi-binary installations still require the legacy destination.
    let dest = if layout.opt.join("sentryusb-current").exists() {
        layout.opt(&format!("sentryusb-{suffix}"))
    } else {
        layout.opt("sentryusb")
    };
    sentryusb_shell::run("mv", &[tmp, &dest]).await?;

    let mut install_warnings: Vec<String> = Vec::new();
    let mut kept_source: Option<std::path::PathBuf> = None;
    if let Files::Zip(staged) = &files {
        match crate::update_file::keep_source(&layout.opt, std::path::Path::new(&kept_source_tmp), staged.version()) {
            Ok(path) => kept_source = Some(path),
            Err(e) => install_warnings.push(format!(
                "The update file's scripts couldn't be kept for the startup migration ({e}); scripts outside the programs may stay at the previous version."
            )),
        }
    }

    // Activate the target's bundled archive scripts for the next boot without
    // depending on GitHub again or restarting the currently running archive.
    if target_help.contains("refresh-archive-scripts") {
        hub.broadcast("update_status", serde_json::json!({
            "status": "updating_scripts", "message": "Updating archive scripts…"
        }));
        if let Err(error) = sentryusb_shell::run_with_timeout(
            std::time::Duration::from_secs(30), &dest, &["refresh-archive-scripts"],
        ).await {
            // Finish recording the installed release so startup migration can
            // retry its scripts; do not leave a new binary with the old tag.
            install_warnings.push(format!("Bundled archive-script refresh failed: {error}; runtime patches and startup migration will retry."));
        }
    }

    // Keep the optional telemetry sampler on the main binary's release and ABI.
    hub.broadcast(
        "update_status",
        serde_json::json!({"status": "installing", "message": "Installing components…"}),
    );
    let installing = |message: &str| {
        hub.broadcast("update_status", serde_json::json!({"status": "installing", "message": message}));
    };
    let telemetry_name = format!("sentryusb-tesla-telemetry-{suffix}");
    // Stage beside the destination for an atomic rename.
    let telemetry_tmp = layout.opt(".sentryusb-tesla-telemetry-update.new");
    let telemetry_tmp = telemetry_tmp.as_str();
    match fetch_optional(source_for(&telemetry_name), &telemetry_name, telemetry_tmp, &installing).await {
        Ok(true) => {
            // The picker repairs this per-CPU symlink when an SD card moves hosts.
            if let Err(e) =
                sentryusb_shell::run("mkdir", &["-p", &root_bin]).await
            {
                install_warnings.push(format!(
                    "telemetry: mkdir /root/bin failed: {e}"
                ));
            }
            if let Err(e) =
                sentryusb_shell::run("mkdir", &["-p", &opt_dir]).await
            {
                install_warnings.push(format!(
                    "telemetry: mkdir /opt/sentryusb failed: {e}"
                ));
            }
            if let Err(e) =
                sentryusb_shell::run("chmod", &["+x", telemetry_tmp]).await
            {
                install_warnings.push(format!(
                    "telemetry: chmod +x failed: {e}"
                ));
            }
            let telemetry_dest = layout.opt(&format!("sentryusb-tesla-telemetry-{suffix}"));
            let telemetry_link = format!("{root_bin}/sentryusb-tesla-telemetry");
            // Move first so a failed install cannot leave a dangling symlink.
            let install_result =
                match sentryusb_shell::run("mv", &[telemetry_tmp, &telemetry_dest])
                    .await
                {
                    Ok(_) => {
                        sentryusb_shell::run(
                            "ln",
                            &["-sfn", &telemetry_dest, &telemetry_link],
                        )
                        .await
                        .map(|_| ())
                    }
                    Err(e) => Err(e),
                };
            match install_result {
                Ok(_) if !layout.live => {}
                Ok(_) => {
                    // Activate the new sampler without waiting for reboot.
                    let _ = sentryusb_shell::run(
                        "systemctl",
                        &["daemon-reload"],
                    )
                    .await;
                    let _ = sentryusb_shell::run(
                        "systemctl",
                        &["restart", "sentryusb-telemetry"],
                    )
                    .await;
                }
                Err(e) => {
                    install_warnings.push(format!(
                        "telemetry binary install FAILED \
                         (install to {telemetry_dest} + symlink from \
                         {telemetry_link}): \
                         {e} — likely read-only rootfs; if your image \
                         uses an overlay you may need to remount manually \
                         or wait for the next reboot"
                    ));
                    // Remove the failed staging file.
                    let _ = sentryusb_shell::run("rm", &["-f", telemetry_tmp]).await;
                }
            }
        }
        Err(warning) => install_warnings.push(warning),
        // Older releases may not include the optional sampler.
        Ok(false) => tracing::info!("release does not include {telemetry_name}; skipping"),
    }

    // Keep the optional BLE-action CLI on the main binary's protocol version.
    let action_name = format!("sentryusb-ble-action-{suffix}");
    // Stage beside the destination for an atomic rename.
    let action_tmp = layout.opt(".sentryusb-ble-action-update.new");
    let action_tmp = action_tmp.as_str();
    match fetch_optional(source_for(&action_name), &action_name, action_tmp, &installing).await {
        Ok(true) => {
            if let Err(e) =
                sentryusb_shell::run("mkdir", &["-p", &root_bin]).await
            {
                install_warnings.push(format!(
                    "ble-action: mkdir /root/bin failed: {e}"
                ));
            }
            if let Err(e) =
                sentryusb_shell::run("mkdir", &["-p", &opt_dir]).await
            {
                install_warnings.push(format!(
                    "ble-action: mkdir /opt/sentryusb failed: {e}"
                ));
            }
            if let Err(e) =
                sentryusb_shell::run("chmod", &["+x", action_tmp]).await
            {
                install_warnings.push(format!(
                    "ble-action: chmod +x failed: {e}"
                ));
            }
            // Move first so a failed install cannot leave a dangling symlink.
            let action_dest = layout.opt(&format!("sentryusb-ble-action-{suffix}"));
            let action_link = format!("{root_bin}/sentryusb-ble-action");
            let install_result =
                match sentryusb_shell::run("mv", &[action_tmp, &action_dest])
                    .await
                {
                    Ok(_) => {
                        sentryusb_shell::run(
                            "ln",
                            &["-sfn", &action_dest, &action_link],
                        )
                        .await
                        .map(|_| ())
                    }
                    Err(e) => Err(e),
                };
            if let Err(e) = install_result {
                install_warnings.push(format!(
                    "ble-action binary install FAILED \
                     (install to {action_dest} + symlink from \
                     {action_link}): {e} — \
                     likely read-only rootfs"
                ));
                let _ = sentryusb_shell::run("rm", &["-f", action_tmp]).await;
            }
        }
        Err(warning) => install_warnings.push(warning),
        Ok(false) => tracing::info!("release does not include {action_name}; skipping"),
    }

    // Record the listed tag, the requested one, or resolve the tag backing `/latest`.
    let repo = update_repo();
    let tag = match file_tag {
        Some(v) => v,
        None => {
            let api_url = format!(
                "https://api.github.com/repos/{}/releases/latest",
                repo
            );
            match crate::http_client()
                .get(&api_url)
                .header("User-Agent", "sentryusb-updater")
                .timeout(std::time::Duration::from_secs(10))
                .send()
                .await
            {
                Ok(resp) => resp
                    .json::<serde_json::Value>()
                    .await
                    .ok()
                    .and_then(|v| {
                        v.get("tag_name")
                            .and_then(|t| t.as_str())
                            .map(|s| s.trim().to_string())
                    })
                    .unwrap_or_default(),
                Err(_) => String::new(),
            }
        }
    };

    if !tag.is_empty() {
        let _ = std::fs::write(layout.opt.join("version"), &tag);
    }

    // Refresh and reapply hardware-specific runtime patches after the binary swap.
    hub.broadcast(
        "update_status",
        serde_json::json!({"status": "updating_scripts", "message": "Updating scripts…"}),
    );
    let patches_path = layout.local_bin.join("sentryusb-apply-runtime-patches").to_string_lossy().into_owned();
    let patches_path = patches_path.as_str();
    // Pin the helper to the installed tag. With no tag, retain an existing
    // helper or bootstrap from main only when no helper exists.
    let patches_ref = if !tag.is_empty() {
        Some(tag.clone())
    } else if std::path::Path::new(patches_path).exists() {
        None
    } else {
        Some("main".to_string())
    };
    let patches_url = patches_ref.as_ref().map(|r| {
        format!(
            "https://raw.githubusercontent.com/{}/{}/setup/pi/apply-runtime-patches.sh",
            repo, r
        )
    });
    // Stage on the target filesystem so replacement is atomic.
    let patches_tmp = layout.local_bin.join(".sentryusb-apply-runtime-patches.new").to_string_lossy().into_owned();
    let patches_tmp = patches_tmp.as_str();
    // `None` keeps the installed helper when the release tag is unknown.
    let download = match &patches_url {
        // An update file brings the helper in its own source.
        _ if from_file => match &kept_source {
            Some(source) => {
                Some(crate::update_file::extract_runtime_patches(source, std::path::Path::new(patches_tmp)).await)
            }
            // Already reported above; the installed helper stays.
            None => None,
        },
        Some(url) => {
            tracing::info!("update.rs: refreshing runtime-patches script from {}", url);
            Some(
                sentryusb_shell::run_with_timeout(
                    std::time::Duration::from_secs(20),
                    "curl",
                    &["-fsSL", "--max-time", "15", "-o", patches_tmp, url],
                )
                .await,
            )
        }
        None => {
            tracing::warn!(
                "update.rs: release tag unknown — keeping the existing runtime-patches \
                 script rather than pulling an unpinned copy from main"
            );
            install_warnings.push(
                "could not determine the release tag, so the existing runtime-patches \
                 script was kept; fixes added in this release may not have applied."
                    .to_string(),
            );
            None
        }
    };
    match download {
        Some(Ok(_)) => {
            // Never replace the live helper with an empty response.
            if std::fs::metadata(patches_tmp)
                .map(|m| m.len() > 0)
                .unwrap_or(false)
            {
                // Validate permissions and syntax before replacing the live helper.
                let staged_ok = sentryusb_shell::run("chmod", &["+x", patches_tmp])
                    .await
                    .is_ok()
                    && sentryusb_shell::run("bash", &["-n", patches_tmp]).await.is_ok();
                if !staged_ok {
                    let _ = std::fs::remove_file(patches_tmp);
                    tracing::error!(
                        "update.rs: staged runtime-patches script failed chmod/syntax check; \
                         keeping the existing one"
                    );
                    install_warnings.push(
                        "the downloaded runtime-patches script was not executable or failed a \
                         syntax check, so the previous one was kept; fixes added in this \
                         release may not have applied."
                            .to_string(),
                    );
                }
                match if staged_ok {
                    std::fs::rename(patches_tmp, patches_path)
                } else {
                    // Validation failure leaves the live helper untouched.
                    Ok(())
                } {
                    Ok(()) if staged_ok => {
                        tracing::info!("update.rs: runtime-patches script refreshed");
                    }
                    Ok(()) => {}
                    Err(e) => {
                        let _ = std::fs::remove_file(patches_tmp);
                        tracing::error!(
                            "update.rs: runtime-patches swap FAILED ({e}); keeping existing script"
                        );
                        install_warnings.push(format!(
                            "runtime-patches script could not be replaced ({e}): this device will \
                             re-run its EXISTING patch script, so fixes added in this release may \
                             not apply. Re-run install-pi.sh manually."
                        ));
                    }
                }
            } else {
                let _ = std::fs::remove_file(patches_tmp);
                if !std::path::Path::new(patches_path).exists() {
                    install_warnings.push(
                        "runtime-patches download empty AND no existing script: board-specific \
                         fixes won't apply this update. Re-run install-pi.sh manually."
                            .to_string(),
                    );
                }
            }
        }
        Some(Err(e)) => {
            let _ = std::fs::remove_file(patches_tmp);
            if !std::path::Path::new(patches_path).exists() {
                install_warnings.push(format!(
                    "runtime-patches download FAILED ({e}) AND no existing script: board-specific \
                     fixes (BCM4345C0 BLE on Rock 4C+, EATT disable, etc.) won't auto-reapply \
                     after this update. Re-run install-pi.sh manually if BLE pairing breaks."
                ));
            } else {
                tracing::warn!(
                    "update.rs: runtime-patches refresh failed ({e}), falling back to existing on-disk script"
                );
            }
        }
        // Tag unknown; retain the existing helper.
        None => {}
    }

    if std::path::Path::new(patches_path).exists() {
        match sentryusb_shell::run_with_timeout(
            std::time::Duration::from_secs(30),
            patches_path,
            &[],
        )
        .await
        {
            Ok(_) => tracing::info!("update.rs: runtime-patches re-applied successfully"),
            Err(e) => install_warnings.push(format!(
                "runtime-patches re-apply FAILED: {e} — board-specific fixes \
                 (BCM4345C0 BLE on Rock 4C+, etc.) may not survive this update; \
                 if BLE pairing is broken after this update, re-run install-pi.sh"
            )),
        }
    }

    if install_warnings.is_empty() {
        Ok(format!(
            "Updated to {}.",
            if tag.is_empty() { "latest".to_string() } else { tag }
        ))
    } else {
        // Keep full journal detail but cap the WebSocket response at 4 KiB.
        for w in &install_warnings {
            tracing::warn!("update.rs: {}", w);
        }
        let joined = install_warnings.join("\n  • ");
        let mut msg = format!(
            "Updated to {} — but with warnings:\n  • {}",
            if tag.is_empty() {
                "latest".to_string()
            } else {
                tag.clone()
            },
            joined
        );
        if msg.len() > 4096 {
            msg.truncate(4093);
            msg.push_str("...");
        }
        Ok(msg)
    }
}

/// Reads the per-boot identifier used to verify that an update rebooted.
pub(crate) fn read_boot_id() -> Option<String> {
    std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub async fn get_version() -> (StatusCode, Json<serde_json::Value>) {
    let version = env!("CARGO_PKG_VERSION");
    let sbc_model = get_sbc_model();

    let installed = std::fs::read_to_string("/opt/sentryusb/version")
        .or_else(|_| std::fs::read_to_string("/root/.sentryusb_version"))
        .unwrap_or_else(|_| version.to_string());

    // A developer build is marked on every page; the short device mark in
    // that watermark ties a screenshot to the Pi it came from.
    let developer_build = is_developer_build(&installed);
    let device_mark = if developer_build {
        tokio::task::spawn_blocking(crate::integration::reading::device_id)
            .await
            .ok()
            .flatten()
            .map(|id| id.chars().take(4).collect::<String>())
    } else {
        None
    };

    (StatusCode::OK, Json(serde_json::json!({
        "version": installed.trim(),
        "binary_version": version,
        "sbc_model": sbc_model,
        // The version file changes before reboot, so clients compare boot IDs.
        "boot_id": read_boot_id(),
        "developer_build": developer_build,
        "device_mark": device_mark,
    })))
}

/// The patch number of a version's base (`5` or `5d`) split into its digits
/// and whether it carries the developer-build marker.
fn split_developer_patch(patch: &str) -> (&str, bool) {
    match patch.strip_suffix('d') {
        Some(digits) if !digits.is_empty() => (digits, true),
        _ => (patch, false),
    }
}

/// A developer build is versioned like a release with a `d` after the patch
/// number: `2026.46.5d`. It is a build handed to someone to try, not a
/// release; the web UI watermarks it.
pub(crate) fn is_developer_build(version: &str) -> bool {
    let v = version.trim().trim_start_matches('v');
    let base = v.split('-').next().unwrap_or(v);
    let parts: Vec<&str> = base.split('.').collect();
    parts.len() == 3
        && parts[..2].iter().all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
        && matches!(split_developer_patch(parts[2]), (digits, true) if digits.chars().all(|c| c.is_ascii_digit()))
}

/// Parses a semver tag, handling prerelease and edge cases.
///
/// A developer build (`2026.46.5d`) parses as its numbers with the
/// prerelease part `d`, so it ranks as a prerelease of that version: newer
/// than `2026.46.4`, older than the official `2026.46.5`. The official
/// release of the same number therefore replaces it like any update.
pub(crate) fn parse_semver(v: &str) -> Option<(u32, u32, u32, String)> {
    let v = v.trim().trim_start_matches('v');
    let (base, mut pre) = match v.find('-') {
        Some(i) => (&v[..i], v[i + 1..].to_string()),
        None => (v, String::new()),
    };
    let parts: Vec<&str> = base.split('.').collect();
    if parts.len() < 3 {
        return None;
    }
    let mut nums = [0u32; 3];
    for (i, p) in parts.iter().take(3).enumerate() {
        let digits = if i == 2 {
            let (digits, developer) = split_developer_patch(p);
            if developer && pre.is_empty() {
                pre = "d".to_string();
            }
            digits
        } else {
            p
        };
        if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        nums[i] = digits.parse().ok()?;
    }
    Some((nums[0], nums[1], nums[2], pre))
}

/// True if `candidate` is newer than `current`. Prerelease-aware:
/// stable beats prerelease at the same base version.
pub(crate) fn is_version_newer(candidate: &str, current: &str) -> bool {
    let c = parse_semver(candidate);
    let u = parse_semver(current);
    let (c, u) = match (c, u) {
        (Some(c), Some(u)) => (c, u),
        _ => return candidate.trim() != current.trim(),
    };
    if c.0 != u.0 {
        return c.0 > u.0;
    }
    if c.1 != u.1 {
        return c.1 > u.1;
    }
    if c.2 != u.2 {
        return c.2 > u.2;
    }
    match (u.3.is_empty(), c.3.is_empty()) {
        (true, true) => false,
        (false, true) => true,   // Stable supersedes prerelease at the same version.
        (true, false) => false,
        (false, false) => c.3 > u.3,
    }
}

/// The pre-release a developer build can go back to. A developer build made
/// on top of a pre-release is newer than it, so the pre-release is not an
/// update, and the only way off the build would be the latest official
/// release, which is older than what the Pi ran before. Offered on the
/// pre-release channel when the pre-release is newer than the latest
/// official release; one that is newer than the developer build is already
/// offered as an ordinary pre-release update.
fn developer_return_prerelease<'a>(
    current: &str,
    include_prerelease: bool,
    stable: Option<&'a ReleaseInfo>,
    prerelease: Option<&'a ReleaseInfo>,
) -> Option<&'a ReleaseInfo> {
    let pre = prerelease?;
    (include_prerelease
        && is_developer_build(current)
        && !is_version_newer(&pre.tag_name, current)
        && stable.is_none_or(|stable| is_version_newer(&pre.tag_name, &stable.tag_name)))
    .then_some(pre)
}

/// Prereleases are tagged like stable releases (`v3.27.3`) and flagged only on
/// GitHub, so the installed tag's own release record decides. A tag missing
/// from the fetched page is not assumed to be a prerelease.
fn is_prerelease_install(current: &str, releases: &[ReleaseInfo]) -> bool {
    let has_suffix = parse_semver(current).is_some_and(|(_, _, _, pre)| !pre.is_empty());
    let tag = current.trim().trim_start_matches('v');
    has_suffix
        || releases
            .iter()
            .any(|r| !r.draft && r.prerelease && r.tag_name.trim().trim_start_matches('v') == tag)
}

pub(crate) fn read_current_version() -> String {
    std::fs::read_to_string("/opt/sentryusb/version")
        .or_else(|_| std::fs::read_to_string("/root/.sentryusb_version"))
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| env!("CARGO_PKG_VERSION").to_string())
}

/// Checks GitHub releases and returns both legacy and current response fields.
pub async fn check_for_update(
    State(_s): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> (StatusCode, Json<serde_json::Value>) {
    let include_prerelease = params.get("include_prerelease").map(String::as_str) == Some("true");
    let result = check_releases(include_prerelease).await;
    // Opt-in device reporting is independent of GitHub availability.
    crate::device_reporting::nudge();
    (StatusCode::OK, Json(result))
}

/// Where the last successful check is kept across restarts. The cache in
/// /tmp is gone after a reboot; this copy is what Home Assistant is told
/// until the next check.
fn last_known_update_path() -> std::path::PathBuf {
    std::path::Path::new(sentryusb_config::mutable_dir()).join(".sentryusb-update-check.json")
}

/// The check Home Assistant's "Check for updates" asks for: the one Settings
/// runs, at most once a minute (a press sooner than that gets the answer of
/// the check before it).
pub(crate) async fn check_for_integration() -> Result<CachedUpdate, String> {
    const MIN_INTERVAL: std::time::Duration = std::time::Duration::from_secs(60);
    static LAST_CHECK: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);

    let due = {
        let mut last = LAST_CHECK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let due = last.is_none_or(|at| at.elapsed() >= MIN_INTERVAL);
        if due {
            *last = Some(std::time::Instant::now());
        }
        due
    };
    if due {
        let result = check_releases(false).await;
        if let Some(error) = result["error"].as_str() {
            return Err(format!("Sentry USB could not check for updates: {error}"));
        }
    }
    Ok(tokio::task::spawn_blocking(cached_update).await.unwrap_or_default())
}

/// Asks GitHub for the releases, compares them with the running version and
/// caches a successful answer for `/api/system/update-status`.
async fn check_releases(mut include_prerelease: bool) -> serde_json::Value {
    let current = read_current_version();
    let can_update = !current.is_empty() && current != "dev";

    // Either the request or saved channel can enable prerelease discovery.
    if !include_prerelease {
        let prefs = crate::preferences::load_prefs();
        if prefs.get("update_channel").and_then(|v| v.as_str()) == Some("prerelease") {
            include_prerelease = true;
        }
    }

    let releases = match fetch_releases().await {
        Ok(rs) => rs,
        Err(msg) => {
            return serde_json::json!({
                "available": false,
                "update_available": false,
                "error": msg,
            });
        }
    };

    let (latest_stable, latest_prerelease) = find_latest_releases(&releases);

    let mut result = serde_json::json!({
        "current_version": current,
        "checked_at": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
    });

    // A prerelease installation may always revert to the latest stable.
    let on_prerelease = is_prerelease_install(&current, &releases);

    if let Some(stable) = latest_stable {
        let stable_available = can_update && is_version_newer(&stable.tag_name, &current);
        result["update_available"] = serde_json::Value::Bool(stable_available);
        result["latest_version"] = serde_json::Value::String(stable.tag_name.clone());
        result["release_url"] = serde_json::Value::String(stable.html_url.clone());
        result["release_notes"] = serde_json::Value::String(stable.body.clone());
        result["stable"] = serde_json::json!({
            "version": stable.tag_name,
            "release_url": stable.html_url,
            "release_notes": stable.body,
            "available": stable_available,
        });

        if on_prerelease && can_update && !stable_available {
            result["revert_stable"] = serde_json::json!({
                "version": stable.tag_name,
                "release_url": stable.html_url,
                "release_notes": stable.body,
            });
        }
    } else {
        result["update_available"] = serde_json::Value::Bool(false);
    }

    if let Some(pre) = developer_return_prerelease(&current, include_prerelease, latest_stable, latest_prerelease) {
        result["revert_prerelease"] = serde_json::json!({
            "version": pre.tag_name,
            "release_url": pre.html_url,
            "release_notes": pre.body,
        });
    }

    if include_prerelease {
        if let Some(pre) = latest_prerelease {
            let pre_available = can_update && is_version_newer(&pre.tag_name, &current);
            result["prerelease"] = serde_json::json!({
                "version": pre.tag_name,
                "release_url": pre.html_url,
                "release_notes": pre.body,
                "available": pre_available,
            });
        }
    }

    // Cache the result for subsequent Settings loads, and keep a copy that
    // survives a restart.
    if let Ok(data) = serde_json::to_vec(&result) {
        let _ = std::fs::write(UPDATE_CHECK_CACHE, &data);
        let last_known = last_known_update_path();
        let temporary = last_known.with_extension("json.tmp");
        if std::fs::write(&temporary, &data).is_ok() {
            let _ = std::fs::rename(&temporary, &last_known);
        }
    }

    result
}

#[derive(Clone)]
struct ReleaseInfo {
    tag_name: String,
    html_url: String,
    body: String,
    prerelease: bool,
    draft: bool,
}

/// Fetches recent stable and prerelease records from GitHub.
async fn fetch_releases() -> Result<Vec<ReleaseInfo>, String> {
    let url = format!("https://api.github.com/repos/{}/releases?per_page=20", update_repo());
    let body = crate::release_download::get_json(&url, &|_| {})
        .await
        .map_err(|e| format!("Couldn't check GitHub for updates. {}", e.sentence()))?;

    let arr = body
        .as_array()
        .ok_or_else(|| "Couldn't check GitHub for updates. GitHub sent an unexpected reply; try again in a few minutes.".to_string())?;

    Ok(arr
        .iter()
        .map(|v| ReleaseInfo {
            tag_name: v.get("tag_name").and_then(|s| s.as_str()).unwrap_or("").to_string(),
            html_url: v.get("html_url").and_then(|s| s.as_str()).unwrap_or("").to_string(),
            body: v.get("body").and_then(|s| s.as_str()).unwrap_or("").to_string(),
            prerelease: v.get("prerelease").and_then(|s| s.as_bool()).unwrap_or(false),
            draft: v.get("draft").and_then(|s| s.as_bool()).unwrap_or(false),
        })
        .filter(|r| !r.tag_name.is_empty())
        .collect())
}

/// Selects the first non-draft stable and prerelease from GitHub's newest-first list.
fn find_latest_releases(releases: &[ReleaseInfo]) -> (Option<&ReleaseInfo>, Option<&ReleaseInfo>) {
    let mut stable: Option<&ReleaseInfo> = None;
    let mut prerelease: Option<&ReleaseInfo> = None;
    for r in releases {
        if r.draft {
            continue;
        }
        if r.prerelease {
            if prerelease.is_none() {
                prerelease = Some(r);
            }
        } else if stable.is_none() {
            stable = Some(r);
        }
        if stable.is_some() && prerelease.is_some() {
            break;
        }
    }
    (stable, prerelease)
}

/// Returns the last cached update check; live progress uses the WebSocket channel.
pub async fn get_update_status(State(_s): State<AppState>) -> (StatusCode, Json<serde_json::Value>) {
    match std::fs::read_to_string(UPDATE_CHECK_CACHE) {
        Ok(s) => match serde_json::from_str::<serde_json::Value>(&s) {
            Ok(v) => (StatusCode::OK, Json(v)),
            Err(_) => (
                StatusCode::OK,
                Json(serde_json::json!({"update_available": false})),
            ),
        },
        Err(_) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "update_available": false,
                "checked_at": "",
            })),
        ),
    }
}

/// What the last update check found, without checking again.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct CachedUpdate {
    /// Whether a newer release exists, by the last successful check. `None`
    /// when this Pi has never completed one.
    pub available: Option<bool>,
    /// The newest release the check found on this Pi's update channel.
    pub latest_version: Option<String>,
}

pub(crate) fn cached_update() -> CachedUpdate {
    // This boot's check when there is one, else the last one kept on disk.
    let read = |path: &std::path::Path| {
        std::fs::read_to_string(path).ok().and_then(|cache| serde_json::from_str::<serde_json::Value>(&cache).ok())
    };
    let Some(cache) = read(std::path::Path::new(UPDATE_CHECK_CACHE)).or_else(|| read(&last_known_update_path()))
    else {
        return CachedUpdate::default();
    };
    let prerelease_channel = crate::preferences::load_prefs()
        .get("update_channel")
        .and_then(|v| v.as_str())
        == Some("prerelease");
    cached_update_in(&cache, &read_current_version(), prerelease_channel)
}

/// The cached check compared with the version running now, so `available`
/// turns false once the update it found is installed.
fn cached_update_in(cache: &serde_json::Value, current: &str, prerelease_channel: bool) -> CachedUpdate {
    fn version(value: &serde_json::Value) -> Option<&str> {
        value.as_str().map(str::trim).filter(|v| !v.is_empty())
    }
    let stable = version(&cache["latest_version"]);
    let prerelease = if prerelease_channel { version(&cache["prerelease"]["version"]) } else { None };
    let latest_version = match (stable, prerelease) {
        (Some(stable), Some(prerelease)) if is_version_newer(prerelease, stable) => Some(prerelease),
        (stable, prerelease) => stable.or(prerelease),
    };
    let available = if current.is_empty() || current == "dev" {
        None
    } else {
        let newer = |version: Option<&str>| version.map(|v| is_version_newer(v, current));
        match (newer(stable), newer(prerelease)) {
            (None, None) => None,
            (stable, prerelease) => Some(stable == Some(true) || prerelease == Some(true)),
        }
    };
    CachedUpdate { available, latest_version: latest_version.map(str::to_owned) }
}

#[cfg(test)]
mod developer_build_tests {
    use super::*;

    #[test]
    fn a_d_after_the_patch_number_marks_a_developer_build() {
        for version in ["2026.46.5d", "v2026.46.5d", " v2026.49.12d\n"] {
            assert!(is_developer_build(version), "{version}");
        }
        for version in ["2026.46.5", "v2026.46.5", "2026.46.d", "2026.46d.5", "2026.46.5dd", "2026.46.5-d", "dev", "", "0.1.0"] {
            assert!(!is_developer_build(version), "{version}");
        }
    }

    #[test]
    fn a_developer_build_ranks_just_below_the_official_release_of_its_number() {
        assert_eq!(parse_semver("v2026.46.5d"), Some((2026, 46, 5, "d".to_string())));
        // The official release of the same number replaces it.
        assert!(is_version_newer("v2026.46.5", "v2026.46.5d"));
        assert!(!is_version_newer("v2026.46.5d", "v2026.46.5"));
        // It is still newer than the release before it, and older than the next.
        assert!(is_version_newer("v2026.46.5d", "v2026.46.4"));
        assert!(!is_version_newer("v2026.46.4", "v2026.46.5d"));
        assert!(is_version_newer("v2026.46.6", "v2026.46.5d"));
        // The same developer build is not an update to itself.
        assert!(!is_version_newer("v2026.46.5d", "2026.46.5d"));
    }

    #[test]
    fn a_developer_build_can_go_back_to_the_pre_release_it_was_built_on() {
        let release = |tag: &str, prerelease: bool| ReleaseInfo {
            tag_name: tag.into(), html_url: String::new(), body: String::new(), draft: false, prerelease,
        };
        let stable = release("v2026.49.4", false);
        let pre = release("v2026.50.2", true);
        let back = |current: &str, channel: bool, stable: Option<&ReleaseInfo>, pre: Option<&ReleaseInfo>| {
            developer_return_prerelease(current, channel, stable, pre).map(|r| r.tag_name.clone())
        };
        // A developer build newer than the pre-release, on the pre-release channel.
        assert_eq!(back("2026.50.7d", true, Some(&stable), Some(&pre)).as_deref(), Some("v2026.50.2"));
        assert_eq!(back("2026.50.7d", true, None, Some(&pre)).as_deref(), Some("v2026.50.2"));
        // Only for someone who takes pre-releases, and only from a developer build.
        assert_eq!(back("2026.50.7d", false, Some(&stable), Some(&pre)), None);
        assert_eq!(back("v2026.50.2", true, Some(&stable), Some(&pre)), None);
        // A pre-release newer than the build is an ordinary update, offered as one.
        assert_eq!(back("2026.50.1d", true, Some(&stable), Some(&pre)), None);
        // A pre-release older than the official release is no way back.
        let newer_stable = release("v2026.51.1", false);
        assert_eq!(back("2026.51.2d", true, Some(&newer_stable), Some(&pre)), None);
        assert_eq!(back("2026.50.7d", true, Some(&stable), None), None);
    }

    #[test]
    fn a_developer_build_counts_as_a_prerelease_install() {
        // So Settings offers the way back to the latest official release.
        assert!(is_prerelease_install("v2026.46.5d", &[]));
    }
}

#[cfg(test)]
mod cached_update_tests {
    use super::*;
    use serde_json::json;

    fn found(available: Option<bool>, latest_version: Option<&str>) -> CachedUpdate {
        CachedUpdate { available, latest_version: latest_version.map(str::to_owned) }
    }

    #[test]
    fn the_cached_check_is_compared_with_the_running_version() {
        let cache = json!({"update_available": true, "latest_version": "v3.28.0"});
        assert_eq!(cached_update_in(&cache, "v3.27.0", false), found(Some(true), Some("v3.28.0")));
        // Installed since the check: the stale flag in the cache doesn't count.
        assert_eq!(cached_update_in(&cache, "v3.28.0", false), found(Some(false), Some("v3.28.0")));
        assert_eq!(cached_update_in(&cache, "dev", false), found(None, Some("v3.28.0")));
    }

    #[test]
    fn a_failed_or_missing_check_is_unknown() {
        let failed = json!({"available": false, "update_available": false, "error": "offline"});
        assert_eq!(cached_update_in(&failed, "v3.27.0", false), CachedUpdate::default());
        assert_eq!(cached_update_in(&json!({}), "v3.27.0", true), CachedUpdate::default());
    }

    #[test]
    fn prereleases_count_only_on_the_prerelease_channel() {
        let cache = json!({"latest_version": "v3.27.0", "prerelease": {"version": "v3.28.0-beta.1"}});
        assert_eq!(cached_update_in(&cache, "v3.27.0", false), found(Some(false), Some("v3.27.0")));
        assert_eq!(cached_update_in(&cache, "v3.27.0", true), found(Some(true), Some("v3.28.0-beta.1")));
        // A stable release newer than the prerelease is the latest on both.
        let cache = json!({"latest_version": "v3.28.0", "prerelease": {"version": "v3.28.0-beta.1"}});
        assert_eq!(cached_update_in(&cache, "v3.27.0", true), found(Some(true), Some("v3.28.0")));
    }
}

#[cfg(test)]
mod hardware_identity_tests {
    use super::*;

    #[test]
    fn board_identity_survives_reinstall_and_matches_existing_hash() {
        let first = hardware_serial(["10000000abcdef01\0"], "Serial : 10000000abcdef01").unwrap();
        let reinstalled = hardware_serial([], "Hardware : BCM2712\nSerial : 10000000abcdef01\n").unwrap();
        assert_eq!(hash_serial(&first), hash_serial(&reinstalled));
        assert_eq!(hash_serial(&first), "ae2bb2e75d744f73ee3bcd95ac63b5fb70cbbb1cb2f0e69aff5d21c8e41ef841");
    }

    #[test]
    fn empty_and_placeholder_serials_are_not_devices() {
        assert!(hardware_serial(["\0", "0000000000000000"], "Hardware : BCM2712\nSerial : 00000000").is_none());
        assert!(hardware_serial(["unknown", "0x0000"], "").is_none());
        assert_eq!(hardware_serial(["0000000000000000"], "Serial : 123456789abcdef0").as_deref(), Some("123456789abcdef0"));
    }

    #[tokio::test]
    async fn slow_shutdown_is_not_reported_as_a_failed_reboot() {
        use std::time::Duration;
        let ms = Duration::from_millis;
        // Still stopping at the deadline: keep waiting for systemd to end us.
        let pending = await_reboot_with(ms(1), ms(1), || async { true });
        assert!(tokio::time::timeout(ms(50), pending).await.is_err());
        // Shutdown never began, or was abandoned: report the failure.
        let polls = std::cell::Cell::new(0);
        let e = await_reboot_with(ms(1), ms(1), || { polls.set(polls.get() + 1); async { polls.get() < 3 } }).await;
        assert_eq!(e.to_string(), "Device did not reboot after update");
        assert_eq!(polls.get(), 3);
    }
}

#[cfg(test)]
mod prerelease_install_tests {
    use super::*;

    fn release(tag: &str, prerelease: bool) -> ReleaseInfo {
        ReleaseInfo { tag_name: tag.into(), html_url: String::new(), body: String::new(), prerelease, draft: false }
    }

    fn releases() -> Vec<ReleaseInfo> {
        vec![release("v3.27.3", true), release("v3.27.2", true), release("v3.27.1", true), release("v3.27.0", false), release("v3.26.8", false)]
    }

    #[test]
    fn plain_tagged_prerelease_uses_the_github_flag() {
        assert!(is_prerelease_install("v3.27.1", &releases()));
        assert!(is_prerelease_install("3.27.3", &releases()));
    }

    #[test]
    fn stable_installs_are_not_prereleases() {
        assert!(!is_prerelease_install("v3.27.0", &releases()));
        assert!(!is_prerelease_install("v3.26.8", &releases()));
    }

    #[test]
    fn a_tag_missing_from_the_page_is_not_assumed_prerelease() {
        assert!(!is_prerelease_install("v3.20.0", &releases()));
        assert!(!is_prerelease_install("v3.28.0", &releases()));
    }

    #[test]
    fn suffixed_prerelease_still_counts() {
        assert!(is_prerelease_install("v3.27.0-beta.1", &releases()));
        assert!(is_prerelease_install("v3.27.1-rc1", &[]));
    }

    #[test]
    fn drafts_never_count() {
        let mut list = releases();
        list.push(ReleaseInfo { draft: true, ..release("v3.29.0", true) });
        assert!(!is_prerelease_install("v3.29.0", &list));
    }
}

/// Install from a file: the installer above, fed from an uploaded zip that
/// `tools/make-update-zip.py` made, on a Pi that is a temporary directory.
#[cfg(all(test, unix))]
mod install_from_file_tests {
    use super::*;
    use crate::update_file::testing::{BOARD, fake_program, stage, tool_zip};
    use std::path::{Path, PathBuf};

    const OLD: &str = "#!/bin/sh\n# the program installed before\n";

    struct Pi {
        dir: tempfile::TempDir,
        layout: Layout,
        /// The installed main program, as the boot picker or the unit runs it.
        program: PathBuf,
    }

    /// A Pi on v2026.49.4. `picker` is the layout of current images, where
    /// `sentryusb-current` points at the board's own program.
    fn pi(picker: bool) -> Pi {
        let dir = tempfile::tempdir().unwrap();
        let opt = dir.path().join("opt/sentryusb");
        let local_bin = dir.path().join("usr/local/bin");
        std::fs::create_dir_all(&opt).unwrap();
        std::fs::create_dir_all(&local_bin).unwrap();
        let program = if picker {
            std::fs::write(opt.join(format!("sentryusb-{BOARD}")), OLD).unwrap();
            std::os::unix::fs::symlink(opt.join(format!("sentryusb-{BOARD}")), opt.join("sentryusb-current")).unwrap();
            opt.join("sentryusb-current")
        } else {
            std::fs::write(opt.join("sentryusb"), OLD).unwrap();
            opt.join("sentryusb")
        };
        std::fs::write(opt.join("version"), "v2026.49.4").unwrap();
        std::fs::write(local_bin.join("sentryusb-apply-runtime-patches"), "#!/bin/bash\n# the helper installed before\n").unwrap();
        let layout = Layout { opt, root_bin: dir.path().join("root/bin"), local_bin, live: false };
        Pi { dir, layout, program }
    }

    impl Pi {
        async fn upload(&self, zip: &Path) -> Origin {
            Origin::File(stage(&self.dir.path().join("mutable/sentryusb-update-file"), zip).await)
        }

        fn staged_zip(&self) -> PathBuf {
            self.dir.path().join("mutable/sentryusb-update-file/update.zip")
        }

        fn read(&self, path: &str) -> String {
            std::fs::read_to_string(self.dir.path().join(path)).unwrap_or_else(|e| panic!("{path}: {e}"))
        }

        fn has(&self, path: &str) -> bool {
            std::fs::symlink_metadata(self.dir.path().join(path)).is_ok()
        }
    }

    fn statuses(updates: &mut tokio::sync::broadcast::Receiver<Vec<u8>>) -> Vec<(String, String)> {
        let mut seen = Vec::new();
        while let Ok(bytes) = updates.try_recv() {
            let message: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(message["type"], "update_status");
            let entry = (
                message["data"]["status"].as_str().unwrap().to_string(),
                message["data"]["message"].as_str().unwrap_or_default().to_string(),
            );
            if seen.last() != Some(&entry) {
                seen.push(entry);
            }
        }
        seen
    }

    #[tokio::test]
    async fn an_uploaded_build_is_installed_like_a_release_and_recorded_as_its_version() {
        for picker in [true, false] {
            let pi = pi(picker);
            let zip = tool_zip(&pi.dir.path().join("build"), &[BOARD, "linux-armv7"], "2026.49.5d");
            let origin = pi.upload(&zip).await;
            // An earlier build of the same number was installed and migrated.
            std::fs::write(pi.layout.opt.join(".migrated-2026.49.5d"), "migrated\n").unwrap();

            let hub = sentryusb_ws::Hub::new();
            let mut updates = hub.subscribe();
            let outcome = install(&hub, &origin, BOARD, &pi.layout).await.unwrap();
            assert_eq!(outcome, "Updated to 2026.49.5d.");

            // The board's programs are in place, swapped in beside the old ones.
            assert_eq!(std::fs::read_to_string(&pi.program).unwrap(), fake_program("sentryusb 2026.49.5d"));
            assert_eq!(pi.has("opt/sentryusb/sentryusb"), !picker);
            for helper in ["sentryusb-tesla-telemetry", "sentryusb-ble-action"] {
                let installed = pi.layout.opt.join(format!("{helper}-{BOARD}"));
                assert_eq!(std::fs::read_to_string(&installed).unwrap(), fake_program(&format!("{helper} 2026.49.5d")));
                assert_eq!(std::fs::read_link(pi.layout.root_bin.join(helper)).unwrap(), installed);
            }
            assert!(!pi.has("opt/sentryusb/sentryusb-linux-armv7"), "another board's build is not installed");
            // The new program refreshed the archive scripts it carries.
            assert_eq!(pi.read("opt/sentryusb/refreshed"), "sentryusb 2026.49.5d\n");
            // The runtime-patches helper came from the zip's source and ran.
            assert!(pi.read("usr/local/bin/sentryusb-apply-runtime-patches").contains("helper from the update file"));
            assert_eq!(pi.read("usr/local/bin/patches-applied"), "applied\n");

            // The startup migration finds this build's source, and runs again.
            let kept = crate::update_file::kept_source(&pi.layout.opt, "2026.49.5d").unwrap();
            let listing = std::process::Command::new("tar").arg("-tzf").arg(&kept).output().unwrap();
            assert!(String::from_utf8(listing.stdout).unwrap().lines().any(|l| l == "sentryusb-2026.49.5d/run/archiveloop"));
            assert!(!pi.has("opt/sentryusb/.migrated-2026.49.5d"));
            for leftover in [".sentryusb-update.new", ".update-file-source.new", ".sentryusb-tesla-telemetry-update.new", ".sentryusb-ble-action-update.new"] {
                assert!(!pi.has(&format!("opt/sentryusb/{leftover}")), "{leftover}");
            }

            // Progress is the normal update's, on the same topic.
            assert_eq!(statuses(&mut updates), [
                ("remounting", "Preparing filesystem…"),
                ("downloading", "Unpacking update…"),
                ("installing", "Installing update…"),
                ("updating_scripts", "Updating archive scripts…"),
                ("installing", "Installing components…"),
                ("updating_scripts", "Updating scripts…"),
            ].map(|(status, message)| (status.to_string(), message.to_string())));

            // The installed version is the manifest's: a developer build.
            let installed = pi.read("opt/sentryusb/version");
            assert_eq!(installed, "2026.49.5d");
            assert!(is_developer_build(&installed));
            // The update check offers the official release of the same number
            // or a higher one, and nothing lower.
            for (latest, offered) in [("v2026.49.5", true), ("v2026.49.6", true), ("v2026.50.0", true), ("v2026.49.4", false)] {
                assert_eq!(is_version_newer(latest, &installed), offered, "{latest}");
                let cache = serde_json::json!({"latest_version": latest});
                assert_eq!(cached_update_in(&cache, &installed, false).available, Some(offered), "{latest}");
            }
            // With nothing newer out, Settings offers the way back to the latest release.
            assert!(is_prerelease_install(&installed, &[]));

            // Installing leaves the upload to the caller, which discards it on success.
            assert!(pi.staged_zip().exists());
        }
    }

    #[tokio::test]
    async fn a_build_whose_program_does_not_run_changes_nothing() {
        let pi = pi(true);
        let build = pi.dir.path().join("build");
        let zip = {
            let programs = crate::update_file::testing::programs(&build, &[BOARD], "2026.49.5d");
            std::fs::write(programs.join(format!("sentryusb-{BOARD}")), "#!/bin/sh\necho 'cannot start' >&2\nexit 1\n").unwrap();
            let source = crate::update_file::testing::fake_source(&build);
            crate::update_file::testing::tool(&[
                "--programs", programs.to_str().unwrap(), "--source", source.to_str().unwrap(),
                "--version", "2026.49.5d", "--note", "Broken build", "--commit", "b5341f24da3d",
                "--out", build.join("out").to_str().unwrap(), "--skip-program-check",
            ])
            .unwrap()
        };
        let origin = pi.upload(&zip).await;
        let error = install(&sentryusb_ws::Hub::new(), &origin, BOARD, &pi.layout).await.unwrap_err();
        assert!(error.to_string().contains("cannot start"), "{error}");

        assert_eq!(std::fs::read_to_string(&pi.program).unwrap(), OLD);
        assert_eq!(pi.read("opt/sentryusb/version"), "v2026.49.4");
        assert!(crate::update_file::kept_source(&pi.layout.opt, "2026.49.5d").is_some_and(|kept| !kept.exists()));
        assert!(pi.read("usr/local/bin/sentryusb-apply-runtime-patches").contains("the helper installed before"));
        assert!(!pi.has("root/bin"));
    }

    #[tokio::test]
    async fn a_staged_file_damaged_since_its_upload_changes_nothing() {
        let pi = pi(false);
        let zip = tool_zip(&pi.dir.path().join("build"), &[BOARD], "2026.49.5d");
        let origin = pi.upload(&zip).await;

        // Damage the main program's packed bytes; the zip's listing still reads.
        let mut bytes = std::fs::read(pi.staged_zip()).unwrap();
        let name = format!("sentryusb-{BOARD}");
        let header = bytes.windows(4 + 26 + name.len()).position(|w| w.starts_with(b"PK\x03\x04") && w.ends_with(name.as_bytes())).unwrap();
        let data = header + 30 + name.len() + u16::from_le_bytes([bytes[header + 28], bytes[header + 29]]) as usize;
        for byte in &mut bytes[data + 8..data + 24] {
            *byte ^= 0x5a;
        }
        std::fs::write(pi.staged_zip(), bytes).unwrap();

        let error = install(&sentryusb_ws::Hub::new(), &origin, BOARD, &pi.layout).await.unwrap_err().to_string();
        assert!(error.starts_with(&format!("Couldn't unpack the update file. The update file's copy of {name} ")), "{error}");
        assert!(error.ends_with(" Upload the file again. Your installed version wasn't changed."), "{error}");
        assert_eq!(std::fs::read_to_string(&pi.program).unwrap(), OLD);
        assert_eq!(pi.read("opt/sentryusb/version"), "v2026.49.4");
        assert!(!pi.has("opt/sentryusb/.sentryusb-update.new"));

        // Gone altogether: the same, before anything is touched.
        std::fs::remove_file(pi.staged_zip()).unwrap();
        let error = install(&sentryusb_ws::Hub::new(), &origin, BOARD, &pi.layout).await.unwrap_err().to_string();
        assert_eq!(error, "Couldn't read the update file. The uploaded update file is no longer on the Pi. Upload the file again. Your installed version wasn't changed.");
    }
}
