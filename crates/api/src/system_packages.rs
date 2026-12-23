//! Operating-system package updates (apt), from Settings > Updates.
//!
//! Checking never unlocks the system partition: apt's package lists and its
//! download cache are pointed at the footage partition, which is writable and
//! has the room (a full upgrade can be a few hundred megabytes, more than
//! `/mutable` holds).
//!
//! Installing does unlock it, for as long as dpkg runs. Packages replace
//! libraries that running programs still have open, so the partition often
//! cannot be locked again until those programs restart; the install therefore
//! always ends by asking for a restart, and the lock comes back with it.
//!
//! Packages that can stop the Pi from starting or from reaching the network
//! (kernel, device firmware, boot firmware) are a separate, opt-in group. The
//! Wi-Fi firmware Sentry USB installs itself is pinned with `dpkg-divert`
//! (see `wifi_firmware`), so upgrading `firmware-brcm80211` leaves it alone.
//!
//! A power cut mid-install leaves dpkg half done. Every install starts with
//! `dpkg --configure -a`, so running it again finishes what was interrupted.

use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, BufReader};
use tracing::{info, warn};

use crate::router::AppState;

/// apt's lists and downloads: on the footage partition, never the system one.
const WORK_DIR: &str = "/backingfiles/apt";
const STATE_DIR: &str = "/mutable/system-packages";
const STATE_FILE: &str = "/mutable/system-packages/state.json";
const LOG_FILE: &str = "/mutable/system-packages/last.log";
/// How long the car is asked to stay awake for an install.
const KEEP_AWAKE: Duration = Duration::from_secs(45 * 60);
const CHECK_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const INSTALL_TIMEOUT: Duration = Duration::from_secs(40 * 60);
/// A check older than this is forgotten and its lists deleted: they take
/// footage space, and what they say is pending is out of date by then.
const CHECK_KEPT: i64 = 24 * 60 * 60;

static RUNNING: AtomicBool = AtomicBool::new(false);

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct Pending {
    pub name: String,
    pub from: String,
    pub to: String,
    /// Kernel, device firmware or boot firmware.
    pub boot: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct PackagesState {
    /// idle | checking | installing | restart_needed | failed
    pub state: String,
    pub message: String,
    pub progress: u8,
    pub updated_at: i64,
    /// Unix time of the last finished check; 0 before the first.
    pub checked_at: i64,
    pub pending: Vec<Pending>,
}

impl Default for PackagesState {
    fn default() -> Self {
        PackagesState { state: "idle".into(), message: String::new(), progress: 0, updated_at: 0, checked_at: 0, pending: Vec::new() }
    }
}

fn read_state() -> PackagesState {
    std::fs::read_to_string(STATE_FILE).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn write_state(hub: &sentryusb_ws::Hub, s: &PackagesState) {
    let _ = std::fs::create_dir_all(STATE_DIR);
    if let Ok(json) = serde_json::to_string(s) {
        let tmp = format!("{STATE_FILE}.tmp");
        if std::fs::write(&tmp, &json).is_ok() {
            let _ = std::fs::rename(&tmp, STATE_FILE);
        }
    }
    hub.broadcast("system_packages_status", s);
}

fn step(hub: &sentryusb_ws::Hub, base: &PackagesState, state: &str, progress: u8, message: &str) -> PackagesState {
    let s = PackagesState {
        state: state.into(),
        message: message.into(),
        progress,
        updated_at: chrono::Utc::now().timestamp(),
        ..base.clone()
    };
    write_state(hub, &s);
    info!("[packages] {state} {progress}% {message}");
    s
}

/// Kernel, device firmware and boot firmware: the packages that can keep the
/// Pi from starting or from joining Wi-Fi. On Armbian and DietPi boards that
/// includes the device tree (`linux-dtb-*`), the bootloader
/// (`linux-u-boot-*`), Armbian's firmware and the board support package.
pub fn is_boot_package(name: &str) -> bool {
    const PREFIXES: [&str; 13] = [
        "linux-image", "linux-headers", "linux-base", "linux-kbuild", "firmware-",
        "raspi-firmware", "raspberrypi-bootloader", "raspberrypi-kernel", "rpi-eeprom",
        "linux-dtb-", "linux-u-boot-", "armbian-firmware", "armbian-bsp-",
    ];
    PREFIXES.iter().any(|p| name.starts_with(p)) || matches!(name, "bluez-firmware" | "wireless-regdb")
}

/// The upgrades in `apt-get -s --with-new-pkgs upgrade` output (what `apt
/// upgrade` does: a kernel update arrives as a new package its meta-package
/// now depends on). An upgrade line reads
/// `Inst name [old] (new origin [arch])`; a line without `[old]` is a newly
/// installed dependency, which is not listed.
pub fn parse_simulation(output: &str) -> Vec<Pending> {
    let mut out: Vec<Pending> = output
        .lines()
        .filter_map(|line| {
            let rest = line.strip_prefix("Inst ")?;
            let (name, rest) = rest.split_once(' ')?;
            let rest = rest.strip_prefix('[')?;
            let (from, rest) = rest.split_once(']')?;
            let to = rest.trim_start().strip_prefix('(')?.split_whitespace().next()?;
            Some(Pending { name: name.to_string(), from: from.to_string(), to: to.to_string(), boot: is_boot_package(name) })
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out.dedup_by(|a, b| a.name == b.name);
    out
}

fn apt_dirs() -> Vec<String> {
    vec![
        format!("-oDir::State::lists={WORK_DIR}/lists"),
        format!("-oDir::Cache={WORK_DIR}/cache"),
        format!("-oDir::Cache::archives={WORK_DIR}/cache/archives"),
    ]
}

fn apt_command(args: &[String]) -> tokio::process::Command {
    let mut c = tokio::process::Command::new("apt-get");
    c.args(apt_dirs()).args(args);
    c.env("DEBIAN_FRONTEND", "noninteractive")
        .env("APT_LISTCHANGES_FRONTEND", "none")
        .env("NEEDRESTART_MODE", "l")
        .env("LC_ALL", "C");
    c
}

fn apt_available() -> bool {
    std::path::Path::new("/usr/bin/apt-get").exists() && std::path::Path::new("/backingfiles").is_dir()
}

/// Runs a command to its end, appending its output to the install log and
/// handing each line to `on_line`.
async fn run_logged(mut cmd: tokio::process::Command, timeout: Duration, mut on_line: impl FnMut(&str)) -> anyhow::Result<()> {
    use std::io::Write;
    let mut log = std::fs::OpenOptions::new().create(true).append(true).open(LOG_FILE).ok();
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).spawn()?;
    let stdout = child.stdout.take().expect("piped");
    let stderr = child.stderr.take().expect("piped");
    let errors = tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        let mut kept = Vec::new();
        while let Ok(Some(l)) = lines.next_line().await {
            kept.push(l);
        }
        kept
    });
    let work = async {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(l)) = lines.next_line().await {
            if let Some(f) = log.as_mut() {
                let _ = writeln!(f, "{l}");
            }
            on_line(&l);
        }
        child.wait().await
    };
    let status = tokio::time::timeout(timeout, work).await.map_err(|_| anyhow::anyhow!("It took too long and was stopped."))??;
    let errors = errors.await.unwrap_or_default();
    if let Some(f) = log.as_mut() {
        for l in &errors {
            let _ = writeln!(f, "{l}");
        }
    }
    if status.success() {
        return Ok(());
    }
    let last = errors.iter().rev().find(|l| l.starts_with("E:")).or(errors.last()).cloned().unwrap_or_else(|| format!("apt ended with {status}"));
    anyhow::bail!(last.trim_start_matches("E:").trim().to_string())
}

async fn simulate() -> anyhow::Result<Vec<Pending>> {
    let out = apt_command(&["-s".into(), "--with-new-pkgs".into(), "upgrade".into()]).stdin(Stdio::null()).output().await?;
    if !out.status.success() {
        anyhow::bail!(String::from_utf8_lossy(&out.stderr).lines().last().unwrap_or("apt could not work out the upgrades").to_string());
    }
    Ok(parse_simulation(&String::from_utf8_lossy(&out.stdout)))
}

/// What the page shows: the saved state, corrected for an install that a
/// restart or a power cut ended.
fn current_state() -> PackagesState {
    let mut s = read_state();
    let busy = matches!(s.state.as_str(), "checking" | "installing");
    if busy && !RUNNING.load(Ordering::SeqCst) {
        if s.state == "installing" {
            s.state = "failed".into();
            s.message = "The install was interrupted. Install again to finish it.".into();
        } else {
            s.state = "idle".into();
            s.message.clear();
        }
    }
    if s.state == "idle" && s.checked_at > 0 && chrono::Utc::now().timestamp() - s.checked_at > CHECK_KEPT && !RUNNING.load(Ordering::SeqCst) {
        let _ = std::fs::remove_dir_all(WORK_DIR);
        let _ = std::fs::remove_file(STATE_FILE);
        s = PackagesState::default();
    }
    // The restart that finishes an install has happened once the boot is newer.
    if s.state == "restart_needed" && boot_time().is_some_and(|b| b > s.updated_at) {
        s = PackagesState { checked_at: 0, ..PackagesState::default() };
    }
    s
}

fn boot_time() -> Option<i64> {
    let s = std::fs::read_to_string("/proc/stat").ok()?;
    s.lines().find_map(|l| l.strip_prefix("btime ")).and_then(|v| v.trim().parse().ok())
}

/// GET /api/system/packages
pub async fn get_status(State(_s): State<AppState>) -> (StatusCode, Json<serde_json::Value>) {
    let s = current_state();
    let mut v = serde_json::to_value(&s).unwrap_or_default();
    v["supported"] = apt_available().into();
    (StatusCode::OK, Json(v))
}

/// POST /api/system/packages/check
pub async fn check(State(s): State<AppState>) -> (StatusCode, Json<serde_json::Value>) {
    if !apt_available() {
        return crate::json_error(StatusCode::BAD_REQUEST, "This system has no apt package manager.");
    }
    if RUNNING.swap(true, Ordering::SeqCst) {
        return crate::json_error(StatusCode::CONFLICT, "A check or an install is already running.");
    }
    let hub = s.hub.clone();
    tokio::spawn(async move {
        let base = current_state();
        let base = step(&hub, &base, "checking", 0, "Checking");
        let result: anyhow::Result<Vec<Pending>> = async {
            for dir in ["lists/partial", "cache/archives/partial"] {
                std::fs::create_dir_all(format!("{WORK_DIR}/{dir}"))?;
            }
            let _ = std::fs::create_dir_all(STATE_DIR);
            let _ = std::fs::write(LOG_FILE, "");
            run_logged(apt_command(&["update".into()]), CHECK_TIMEOUT, |_| {}).await?;
            simulate().await
        }
        .await;
        match result {
            Ok(pending) => {
                if pending.is_empty() {
                    // Nothing to install, so the lists have no further use.
                    let _ = std::fs::remove_dir_all(WORK_DIR);
                }
                let done = PackagesState { pending, checked_at: chrono::Utc::now().timestamp(), ..base };
                step(&hub, &done, "idle", 0, "");
            }
            Err(e) => {
                warn!("[packages] check failed: {e}");
                step(&hub, &base, "failed", 0, &format!("Check failed: {e}"));
            }
        }
        RUNNING.store(false, Ordering::SeqCst);
    });
    (StatusCode::ACCEPTED, Json(serde_json::json!({"started": true})))
}

#[derive(Deserialize, Default)]
struct InstallRequest {
    /// Also install kernel, device firmware and boot firmware.
    #[serde(default)]
    include_boot: bool,
}

/// POST /api/system/packages/install
pub async fn install(State(s): State<AppState>, body: String) -> (StatusCode, Json<serde_json::Value>) {
    let req: InstallRequest = serde_json::from_str(&body).unwrap_or_default();
    if !apt_available() {
        return crate::json_error(StatusCode::BAD_REQUEST, "This system has no apt package manager.");
    }
    if crate::drives_handler::is_archiving() {
        return crate::json_error(StatusCode::CONFLICT, "An archive is running. Install after it finishes.");
    }
    if RUNNING.swap(true, Ordering::SeqCst) {
        return crate::json_error(StatusCode::CONFLICT, "A check or an install is already running.");
    }
    let hub = s.hub.clone();
    let keep_awake = s.keep_awake.clone();
    tokio::spawn(async move {
        let base = current_state();
        keep_awake.start("system-update".into(), KEEP_AWAKE).await;
        let result = run_install(&hub, &base, req.include_boot).await;
        keep_awake.stop().await;
        match result {
            Ok(installed) => {
                let done = PackagesState { pending: Vec::new(), ..base };
                step(&hub, &done, "restart_needed", 100, &format!("{installed} installed. Restart to finish."));
            }
            Err(e) => {
                warn!("[packages] install failed: {e}");
                step(&hub, &base, "failed", 0, &format!("Install failed: {e}"));
            }
        }
        RUNNING.store(false, Ordering::SeqCst);
    });
    (StatusCode::ACCEPTED, Json(serde_json::json!({"started": true})))
}

async fn run_install(hub: &sentryusb_ws::Hub, base: &PackagesState, include_boot: bool) -> anyhow::Result<usize> {
    step(hub, base, "installing", 1, "Preparing");
    let pending = simulate().await?;
    let wanted = pending.iter().filter(|p| include_boot || !p.boot).count();
    if wanted == 0 {
        anyhow::bail!("Nothing to install. Check again.");
    }
    // Held to the end of the function; the partition is locked again by the
    // restart, since replaced libraries stay open in running programs.
    let _writable = sentryusb_config::rootfs::WritableRoot::acquire();

    // Finishes an install that a power cut interrupted.
    let mut finish = tokio::process::Command::new("dpkg");
    finish.args(["--configure", "-a", "--force-confdef", "--force-confold"]).env("DEBIAN_FRONTEND", "noninteractive");
    run_logged(finish, INSTALL_TIMEOUT, |_| {}).await?;

    // The kernel and firmware group is skipped by holding it for the length
    // of the upgrade. Naming the other packages to `apt-get install` is not
    // the same thing: that resolves like a full upgrade and can ask to
    // remove packages, which a plain upgrade never does.
    let held = if include_boot { Vec::new() } else { hold_boot_packages(&pending).await };
    let result = upgrade(hub, base, wanted).await;
    if !held.is_empty() {
        let mut args = vec!["unhold"];
        args.extend(held.iter().map(String::as_str));
        if let Err(e) = sentryusb_shell::run("apt-mark", &args).await {
            warn!("[packages] could not release the holds on {held:?}: {e}");
        }
    }
    let installed = result?;

    step(hub, base, "installing", 99, "Removing old kernels");
    if let Err(e) = remove_old_kernels().await {
        warn!("[packages] old kernels were left in place: {e}");
    }

    // Lists and downloads are a few hundred megabytes of footage space.
    let _ = std::fs::remove_dir_all(WORK_DIR);
    let _ = sentryusb_shell::run("sync", &[]).await;
    Ok(installed)
}

/// A kernel package of one specific version, such as
/// `linux-image-6.18.50+rpt-rpi-2712`. The meta-packages that follow the
/// newest kernel (`linux-image-rpi-2712`) are not.
pub fn is_versioned_kernel_package(name: &str) -> bool {
    ["linux-image-", "linux-headers-", "linux-base-", "linux-kbuild-"]
        .iter()
        .any(|p| name.strip_prefix(p).is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_digit())))
}

/// The packages a simulated run would take off the system (`Remv` or `Purg` lines).
pub fn parse_removals(output: &str) -> Vec<String> {
    output
        .lines()
        .filter_map(|l| l.strip_prefix("Remv ").or_else(|| l.strip_prefix("Purg ")))
        .filter_map(|rest| rest.split_whitespace().next().map(str::to_string))
        .collect()
}

/// Removes kernels no longer needed. Each kernel update installs a new
/// versioned kernel beside the old ones, and nothing removes those: on the
/// small system partition they add up. What goes is what `apt autoremove`
/// itself would remove, which keeps the running kernel and the newest one,
/// narrowed to kernel packages so nothing else is touched. If removing them
/// would take anything else with it, nothing is removed.
async fn remove_old_kernels() -> anyhow::Result<()> {
    let out = apt_command(&["-s".into(), "autoremove".into()]).stdin(Stdio::null()).output().await?;
    let old: Vec<String> = parse_removals(&String::from_utf8_lossy(&out.stdout)).into_iter().filter(|n| is_versioned_kernel_package(n)).collect();
    if old.is_empty() {
        return Ok(());
    }
    let mut args: Vec<String> = vec!["-oAPT::Get::AutomaticRemove=false".into(), "purge".into()];
    args.extend(old.iter().cloned());

    let mut dry = vec!["-s".to_string()];
    dry.extend(args.iter().cloned());
    let plan = apt_command(&dry).stdin(Stdio::null()).output().await?;
    let would_go = parse_removals(&String::from_utf8_lossy(&plan.stdout));
    if !plan.status.success() || would_go.iter().any(|n| !old.contains(n)) {
        anyhow::bail!("removing {old:?} would also remove {would_go:?}");
    }

    let mut run = vec!["-y".to_string()];
    run.extend(args);
    run_logged(apt_command(&run), INSTALL_TIMEOUT, |_| {}).await?;
    info!("[packages] removed {} old kernel packages", old.len());
    Ok(())
}

/// Holds the pending kernel and firmware packages and returns the ones this
/// call held, leaving alone any the owner had already put on hold.
async fn hold_boot_packages(pending: &[Pending]) -> Vec<String> {
    let already = sentryusb_shell::run("apt-mark", &["showhold"]).await.unwrap_or_default();
    let already: Vec<&str> = already.lines().map(str::trim).collect();
    let names: Vec<String> = pending.iter().filter(|p| p.boot && !already.contains(&p.name.as_str())).map(|p| p.name.clone()).collect();
    if names.is_empty() {
        return names;
    }
    let mut args = vec!["hold"];
    args.extend(names.iter().map(String::as_str));
    match sentryusb_shell::run("apt-mark", &args).await {
        Ok(_) => names,
        Err(e) => {
            warn!("[packages] could not hold {names:?}: {e}");
            Vec::new()
        }
    }
}

/// The count on apt's summary line, `N upgraded, ...`.
pub fn upgraded_count(line: &str) -> Option<usize> {
    let (n, rest) = line.trim().split_once(' ')?;
    rest.starts_with("upgraded,").then(|| n.parse().ok()).flatten()
}

/// Runs the upgrade (what `apt upgrade` does) and returns how many packages it upgraded.
async fn upgrade(hub: &sentryusb_ws::Hub, base: &PackagesState, expected: usize) -> anyhow::Result<usize> {
    let args: Vec<String> = [
        "-y", "--with-new-pkgs", "-oDpkg::Options::=--force-confdef", "-oDpkg::Options::=--force-confold", "-oDpkg::Use-Pty=0",
        "upgrade",
    ]
    .map(String::from)
    .to_vec();

    // Each package is fetched, unpacked and set up: three lines of progress.
    let total = (expected * 3).max(1);
    let mut seen = 0usize;
    let mut shown = 1u8;
    let upgraded = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(expected));
    let counted = upgraded.clone();
    let hub2 = hub.clone();
    let base2 = base.clone();
    run_logged(apt_command(&args), INSTALL_TIMEOUT, move |line| {
        if let Some(n) = upgraded_count(line) {
            counted.store(n, Ordering::SeqCst);
        }
        let phase = if line.starts_with("Get:") {
            "Downloading"
        } else if line.starts_with("Unpacking ") {
            "Unpacking"
        } else if line.starts_with("Setting up ") {
            "Setting up"
        } else {
            return;
        };
        seen += 1;
        let percent = (2 + seen * 96 / total).min(98) as u8;
        if percent > shown {
            shown = percent;
            step(&hub2, &base2, "installing", percent, phase);
        }
    })
    .await?;
    Ok(upgraded.load(Ordering::SeqCst))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SIMULATION: &str = "\
Reading package lists...
Building dependency tree...
The following NEW packages will be installed:
  linux-image-6.18.65+rpt-rpi-2712
The following packages will be upgraded:
  openssl rsync linux-image-rpi-2712 firmware-brcm80211
Inst libssl3t64 [3.5.1-1] (3.5.4-1~deb13u1 Debian-Security:13/stable-security [arm64])
Inst openssl [3.5.1-1] (3.5.4-1~deb13u1 Debian-Security:13/stable-security [arm64])
Inst linux-image-6.18.65+rpt-rpi-2712 (1:6.18.65-1+rpt1 Raspberry Pi Foundation:stable [arm64])
Inst linux-image-rpi-2712 [1:6.18.60-1+rpt1] (1:6.18.65-1+rpt1 Raspberry Pi Foundation:stable [arm64])
Inst firmware-brcm80211 [1:20260519-1~bpo13+1+rpt2] (1:20260519-1~bpo13+1+rpt4 Raspberry Pi Foundation:stable [all])
Inst rsync [3.4.1+ds1-5] (3.4.1+ds1-5+deb13u1 Debian:13.2/stable [arm64])
Conf openssl (3.5.4-1~deb13u1 Debian-Security:13/stable-security [arm64])
";

    #[test]
    fn upgrades_are_listed_and_new_dependencies_are_not() {
        let pending = parse_simulation(SIMULATION);
        let names: Vec<&str> = pending.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["firmware-brcm80211", "libssl3t64", "linux-image-rpi-2712", "openssl", "rsync"]);
        let rsync = pending.iter().find(|p| p.name == "rsync").unwrap();
        assert_eq!((rsync.from.as_str(), rsync.to.as_str(), rsync.boot), ("3.4.1+ds1-5", "3.4.1+ds1-5+deb13u1", false));
    }

    #[test]
    fn kernel_and_firmware_are_the_opt_in_group() {
        for name in [
            "linux-image-rpi-2712", "linux-image-rpi-v8", "linux-headers-rpi-2712", "linux-base-rpi-v8", "firmware-brcm80211",
            "firmware-realtek", "bluez-firmware", "rpi-eeprom", "wireless-regdb", "raspi-firmware",
        ] {
            assert!(is_boot_package(name), "{name}");
        }
        for name in ["openssl", "rsync", "libc6", "sudo", "wpasupplicant", "linux-libc-dev", "raspi-utils-eeprom", "rpieepromab"] {
            assert!(!is_boot_package(name), "{name}");
        }
    }

    #[test]
    fn armbian_and_dietpi_boot_packages_are_in_the_opt_in_group() {
        // Names from a Radxa Zero 3 on Armbian and a Rock Pi 4C+ on DietPi.
        for name in [
            "linux-image-vendor-rk35xx", "linux-dtb-vendor-rk35xx", "linux-u-boot-radxa-zero3-vendor",
            "linux-u-boot-rockpi-4cplus-current", "armbian-firmware", "armbian-firmware-full",
            "armbian-bsp-cli-radxa-zero3-vendor",
        ] {
            assert!(is_boot_package(name), "{name}");
        }
        for name in ["armbian-config", "armbian-zsh", "armbian-plymouth-theme", "u-boot-tools", "dietpi-software"] {
            assert!(!is_boot_package(name), "{name}");
        }
    }

    #[test]
    fn the_installed_count_comes_from_apts_summary() {
        assert_eq!(upgraded_count("49 upgraded, 2 newly installed, 0 to remove and 18 not upgraded."), Some(49));
        assert_eq!(upgraded_count("0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded."), Some(0));
        assert_eq!(upgraded_count("Setting up openssl (3.5.4-1~deb13u1) ..."), None);
    }

    #[test]
    fn only_versioned_kernels_count_as_old_kernels() {
        for name in [
            "linux-image-6.18.50+rpt-rpi-2712", "linux-headers-6.18.50+rpt-rpi-v8", "linux-headers-6.18.50+rpt-common-rpi",
            "linux-base-6.18.50+rpt-rpi-2712", "linux-kbuild-6.18.50+rpt",
        ] {
            assert!(is_versioned_kernel_package(name), "{name}");
        }
        // The meta-packages, and everything that is not a kernel.
        for name in ["linux-image-rpi-2712", "linux-headers-rpi-v8", "linux-base-rpi-2712", "linux-libc-dev", "libcamera0.7", "firmware-brcm80211"] {
            assert!(!is_versioned_kernel_package(name), "{name}");
        }
    }

    #[test]
    fn removals_are_read_from_a_simulated_run() {
        let out = "Reading package lists...\nRemv linux-image-6.18.50+rpt-rpi-2712 [1:6.18.50-1+rpt1]\nPurg libcamera0.7 [0.7.2]\nInst openssl [1] (2 x [arm64])\n";
        assert_eq!(parse_removals(out), ["linux-image-6.18.50+rpt-rpi-2712", "libcamera0.7"]);
    }

    #[test]
    fn nothing_to_upgrade_is_an_empty_list() {
        assert!(parse_simulation("Reading package lists...\n0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\n").is_empty());
    }
}
