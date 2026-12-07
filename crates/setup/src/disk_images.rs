//! Disk image creation — replaces `create-backingfiles.sh`.
//!
//! Creates FAT32/exFAT disk images for cam, music, lightshow, and boombox
//! drives in /backingfiles/. Wraps & License Plates live as folders on the
//! cam drive — no dedicated partition.

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{bail, Context, Result};

use crate::env::SetupEnv;
use crate::SetupEmitter;

const BACKINGFILES: &str = "/backingfiles";

/// Disk image spec.
struct DriveSpec {
    name: &'static str,
    label: &'static str,
    config_key: &'static str,
    default_fallback: &'static str,
}

const DRIVE_SPECS: &[DriveSpec] = &[
    DriveSpec { name: "cam", label: "CAM", config_key: "CAM_SIZE", default_fallback: "30G" },
    DriveSpec { name: "music", label: "MUSIC", config_key: "MUSIC_SIZE", default_fallback: "4G" },
    DriveSpec { name: "lightshow", label: "LIGHTSHOW", config_key: "LIGHTSHOW_SIZE", default_fallback: "1G" },
    DriveSpec { name: "boombox", label: "BOOMBOX", config_key: "BOOMBOX_SIZE", default_fallback: "100M" },
];

/// One-time cleanup for installs that previously had a dedicated wraps disk.
/// The 4 GB image is no longer used — Wraps & LicensePlate are now folders
/// on the cam drive. Reclaim the space on the next setup re-run.
fn purge_legacy_wraps_disk() {
    let _ = std::fs::remove_file(format!("{}/wraps_disk.bin", BACKINGFILES));
    let _ = std::fs::remove_file(format!("{}/wraps_disk.bin.opts", BACKINGFILES));
    let _ = std::fs::remove_dir("/mnt/wraps");
}

/// Parse a human-readable size like "30G", "4G", "100M" into KB.
pub fn dehumanize(s: &str) -> Result<u64> {
    let s = s.trim().to_uppercase()
        .replace("GB", "G")
        .replace("MB", "M")
        .replace("KB", "K");

    if s == "0" || s.is_empty() {
        return Ok(0);
    }

    if s.ends_with('G') {
        let n: f64 = s.trim_end_matches('G').parse()?;
        Ok((n * 1024.0 * 1024.0) as u64) // KB
    } else if s.ends_with('M') {
        let n: f64 = s.trim_end_matches('M').parse()?;
        Ok((n * 1024.0) as u64)
    } else if s.ends_with('K') {
        let n: f64 = s.trim_end_matches('K').parse()?;
        Ok(n as u64)
    } else {
        // Assume bytes
        let n: u64 = s.parse()?;
        Ok(n / 1024)
    }
}

/// Get available space in KB on /backingfiles, minus a safety margin.
async fn available_space_kb() -> Result<u64> {
    let output = sentryusb_shell::run(
        "df", &["--output=size", "--block-size=1K", &format!("{}/", BACKINGFILES)],
    ).await?;
    let total: u64 = output.lines().last().unwrap_or("0").trim().parse().unwrap_or(0);

    // Reserve 10% capped between 2GB and 10GB
    let ten_pct = total / 10;
    let min_pad = 2 * 1024 * 1024; // 2GB in KB
    let max_pad = 10 * 1024 * 1024; // 10GB in KB
    let padding = ten_pct.max(min_pad).min(max_pad);
    Ok(total.saturating_sub(padding))
}

/// The filesystem inside a drive image.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FsType {
    Fat32,
    Exfat,
}

impl FsType {
    fn from_use_exfat(use_exfat: bool) -> Self {
        if use_exfat { FsType::Exfat } else { FsType::Fat32 }
    }

    fn name(self) -> &'static str {
        match self {
            FsType::Fat32 => "FAT32",
            FsType::Exfat => "exFAT",
        }
    }
}

/// The filesystem a boot sector announces: exFAT carries its name at
/// offset 3, FAT32 at offset 82.
fn boot_sector_fs(sector: &[u8; 512]) -> Option<FsType> {
    if &sector[3..11] == b"EXFAT   " {
        Some(FsType::Exfat)
    } else if &sector[82..90] == b"FAT32   " {
        Some(FsType::Fat32)
    } else {
        None
    }
}

/// Read the filesystem type out of an existing drive image, `None` when it
/// can't be told. `create_drive` has `sfdisk` write an MBR with a single
/// partition and formats that partition, so the type is in the first sector
/// of the first MBR partition (512-byte sectors, as `sfdisk` uses for a
/// regular file). Read from the image itself rather than a remembered
/// setting, so it is right for images made by any earlier version.
fn image_fs_type(file: &Path) -> Option<FsType> {
    let mut image = std::fs::File::open(file).ok()?;
    let mut sector = [0u8; 512];
    image.read_exact(&mut sector).ok()?;
    // An image formatted without a partition table.
    if let Some(fs) = boot_sector_fs(&sector) {
        return Some(fs);
    }
    if sector[510..512] != [0x55, 0xAA] {
        return None;
    }
    let entry = sector[446..510].as_chunks::<16>().0.iter().find(|entry| entry[4] != 0)?;
    let start_lba = u32::from_le_bytes([entry[8], entry[9], entry[10], entry[11]]) as u64;
    if start_lba == 0 {
        return None;
    }
    image.seek(SeekFrom::Start(start_lba * 512)).ok()?;
    image.read_exact(&mut sector).ok()?;
    boot_sector_fs(&sector)
}

pub const FILESYSTEM_CHANGE_MARKER: &str = "/mutable/sentryusb-filesystem-change";

const FILESYSTEM_CHANGE_LOCK: &str = "/run/sentryusb-filesystem-change.lock";

pub struct FilesystemChangeLock {
    _file: std::fs::File,
}

pub fn lock_filesystem_change() -> std::io::Result<FilesystemChangeLock> {
    if std::env::var_os("SENTRYUSB_CONFIG_PATH").is_some_and(|v| !v.is_empty()) {
        lock_filesystem_change_at(&std::env::temp_dir().join("sentryusb-filesystem-change.lock"))
    } else {
        lock_filesystem_change_at(Path::new(FILESYSTEM_CHANGE_LOCK))
    }
}

fn lock_filesystem_change_at(path: &Path) -> std::io::Result<FilesystemChangeLock> {
    let file = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(path)?;
    file.lock()?;
    Ok(FilesystemChangeLock { _file: file })
}

fn is_own_filesystem(dir: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (std::fs::metadata(dir), dir.parent().map(std::fs::metadata)) {
        (Ok(dir), Some(Ok(parent))) => dir.dev() != parent.dev(),
        _ => false,
    }
}

pub fn exfat_setting(value: Option<&str>) -> bool {
    value == Some("true")
}

fn saved_exfat_setting() -> Option<bool> {
    sentryusb_config::parse_file(sentryusb_config::find_config_path())
        .ok()
        .map(|(active, _)| exfat_setting(active.get("USE_EXFAT").map(String::as_str)))
}

pub struct FilesystemChangeRecord {
    marker: PathBuf,
    previous: Option<String>,
}

impl FilesystemChangeRecord {
    pub fn undo(self) {
        let _ = match self.previous {
            Some(previous) => std::fs::write(&self.marker, previous),
            None => std::fs::remove_file(&self.marker),
        };
    }
}

/// Call with `lock_filesystem_change` held, before the config is written.
pub fn record_filesystem_change(
    before: Option<&str>,
    after: Option<&str>,
    setup_finished: bool,
) -> std::io::Result<Option<FilesystemChangeRecord>> {
    let marker = Path::new(FILESYSTEM_CHANGE_MARKER);
    if setup_finished
        && exfat_change(before, after).is_some()
        && !marker.parent().is_some_and(is_own_filesystem)
    {
        return Err(std::io::Error::other("/mutable is not mounted"));
    }
    record_filesystem_change_at(marker, before, after, setup_finished)
}

/// `None` unless the save sets USE_EXFAT to the other value.
fn exfat_change(before: Option<&str>, after: Option<&str>) -> Option<bool> {
    let after = exfat_setting(Some(after.filter(|value| !value.trim().is_empty())?));
    (exfat_setting(before) != after).then_some(after)
}

fn record_filesystem_change_at(
    marker: &Path,
    before: Option<&str>,
    after: Option<&str>,
    setup_finished: bool,
) -> std::io::Result<Option<FilesystemChangeRecord>> {
    if !setup_finished && !marker.parent().is_some_and(Path::is_dir) {
        return Ok(None);
    }
    let previous = std::fs::read_to_string(marker).ok();
    let stale = previous
        .as_deref()
        .is_some_and(|recorded| !change_is_to(Some(recorded), exfat_setting(before)));
    match exfat_change(before, after) {
        Some(after) => std::fs::write(marker, if after { "true" } else { "false" })?,
        None if stale => std::fs::remove_file(marker)?,
        None => return Ok(None),
    }
    Ok(Some(FilesystemChangeRecord { marker: marker.to_path_buf(), previous }))
}

fn filesystem_change_pending_at(marker: &Path, use_exfat: bool) -> bool {
    change_is_to(std::fs::read_to_string(marker).ok().as_deref(), use_exfat)
}

fn change_is_to(recorded: Option<&str>, use_exfat: bool) -> bool {
    match recorded.map(str::trim) {
        Some("true") => use_exfat,
        Some("false") => !use_exfat,
        _ => false,
    }
}

fn finish_filesystem_change(marker: &Path, read: Option<&str>, acted: bool, saved: Option<bool>) {
    let Some(read) = read else { return };
    if std::fs::read_to_string(marker).ok().as_deref() != Some(read) {
        return;
    }
    let waiting = !acted && saved.is_some_and(|saved| change_is_to(Some(read), saved));
    if !waiting {
        let _ = std::fs::remove_file(marker);
    }
}

async fn finish_filesystem_change_locked(read: Option<String>, acted: bool) {
    let _ = tokio::task::spawn_blocking(move || {
        if let Ok(_lock) = lock_filesystem_change() {
            let marker = Path::new(FILESYSTEM_CHANGE_MARKER);
            finish_filesystem_change(marker, read.as_deref(), acted, saved_exfat_setting());
        }
    })
    .await;
}

fn filesystem_change_after_save_at(marker: &Path, saved: Option<bool>, requested: &str) -> bool {
    let use_exfat = exfat_setting(Some(requested));
    match saved {
        Some(saved) if saved != use_exfat => !requested.trim().is_empty(),
        _ => filesystem_change_pending_at(marker, use_exfat),
    }
}

/// Check if an existing image file matches the requested size (within 10MB)
/// and holds the wanted filesystem (if any). An image whose filesystem can't be read
/// counts as matching: it is never recreated on a guess.
fn image_matches(file: &Path, requested_kb: u64, wanted: Option<FsType>) -> bool {
    if requested_kb == 0 {
        return !file.exists();
    }
    let Ok(meta) = std::fs::metadata(file) else {
        return false;
    };
    let current_kb = meta.len() / 1024;
    let diff = (current_kb as i64 - requested_kb as i64).unsigned_abs();
    if diff >= 10240 {
        return false;
    }
    wanted.is_none_or(|wanted| image_fs_type(file).is_none_or(|found| found == wanted))
}

/// A drive image setup has been asked for: name, label, size in KB, file.
type RequestedImage = (&'static str, &'static str, u64, PathBuf);

/// The image each `*_SIZE` setting asks for. `requested` returns the value
/// of a setting, empty when unset.
fn requested_images(dir: &Path, requested: impl Fn(&str) -> String) -> Result<Vec<RequestedImage>> {
    DRIVE_SPECS
        .iter()
        .map(|spec| {
            let raw = requested(spec.config_key);
            let size_kb = if raw.contains('%') {
                dehumanize(spec.default_fallback)?
            } else {
                dehumanize(&raw)?
            };
            Ok((spec.name, spec.label, size_kb, dir.join(format!("{}_disk.bin", spec.name))))
        })
        .collect()
}

fn all_images_match(images: &[RequestedImage], wanted: Option<FsType>) -> bool {
    images.iter().all(|(_, _, size_kb, file)| image_matches(file, *size_kb, wanted))
}

/// Whether the kernel can mount exFAT. Without it setup makes FAT32 images
/// whatever `USE_EXFAT` says.
async fn exfat_kernel_support() -> bool {
    sentryusb_shell::run(
        "bash", &["-c", "grep -q exfat /proc/filesystems || modprobe -n exfat"],
    ).await.is_ok()
}

/// Whether setup will leave the disk images alone: every requested image
/// already exists at its requested size (and filesystem, if `USE_EXFAT` changes), and
/// no legacy wraps disk is waiting to be removed. `create_disk_images` skips
/// all its work on the same test, so a caller can tell beforehand that the
/// images need no free space. `requested` returns the value of a setting
/// (`*_SIZE`, `USE_EXFAT`), empty when unset.
pub async fn images_already_match(requested: impl Fn(&str) -> String) -> bool {
    let requested_exfat = requested("USE_EXFAT");
    let use_exfat_cfg = exfat_setting(Some(requested_exfat.as_str()));
    let marker = Path::new(FILESYSTEM_CHANGE_MARKER);
    let wanted = if filesystem_change_after_save_at(marker, saved_exfat_setting(), &requested_exfat) {
        Some(FsType::from_use_exfat(use_exfat_cfg && exfat_kernel_support().await))
    } else {
        None
    };
    images_already_match_in(Path::new(BACKINGFILES), requested, wanted)
}

fn images_already_match_in(dir: &Path, requested: impl Fn(&str) -> String, wanted: Option<FsType>) -> bool {
    if dir.join("wraps_disk.bin").exists() {
        return false;
    }
    // An unreadable size is left for the real check to report.
    requested_images(dir, requested).is_ok_and(|images| all_images_match(&images, wanted))
}

/// Create a single drive image file with a partition table and filesystem.
async fn create_drive(
    name: &str,
    label: &str,
    size_kb: u64,
    use_exfat: bool,
    emitter: &SetupEmitter,
) -> Result<()> {
    let filename = format!("{}/{}_disk.bin", BACKINGFILES, name);
    let mountpoint = format!("/mnt/{}", name);

    if size_kb == 0 {
        let _ = std::fs::remove_file(&filename);
        let _ = std::fs::remove_file(format!("{}.opts", filename));
        let _ = std::fs::remove_dir(&mountpoint);
        return Ok(());
    }

    emitter.progress(&format!("Allocating {}K for {}...", size_kb, filename));
    let _ = std::fs::remove_file(&filename);
    sentryusb_shell::run("truncate", &["--size", &format!("{}K", size_kb), &filename]).await
        .context("truncate failed")?;

    // Create partition table
    let sfdisk_type = if use_exfat { "type=7" } else { "type=c" };
    sentryusb_shell::run(
        "bash", &["-c", &format!("echo '{}' | sfdisk '{}'", sfdisk_type, filename)],
    ).await.context("sfdisk failed on disk image")?;

    // Find partition offset
    let offset = get_partition_offset(&filename).await?;

    // Set up loop device
    let loopdev = sentryusb_shell::run(
        "losetup", &["-f", "--show", "-o", &offset.to_string(), &filename],
    ).await.context("losetup failed")?.trim().to_string();

    let _ = sentryusb_shell::run("udevadm", &["settle", "--timeout=5"]).await;

    // Format
    emitter.progress(&format!("Creating filesystem with label '{}'", label));
    let format_result = if use_exfat {
        sentryusb_shell::run("mkfs.exfat", &[&loopdev, "-L", label]).await
    } else {
        sentryusb_shell::run("mkfs.vfat", &[&loopdev, "-F", "32", "-n", label]).await
    };

    let _ = sentryusb_shell::run("losetup", &["-d", &loopdev]).await;
    format_result.context("filesystem creation failed")?;

    let _ = std::fs::create_dir_all(&mountpoint);
    emitter.progress(&format!("Drive image {} ready.", filename));
    Ok(())
}

/// Get the byte offset of the first partition in a disk image.
async fn get_partition_offset(filename: &str) -> Result<u64> {
    let bytes_out = sentryusb_shell::run(
        "bash", &["-c", &format!("sfdisk -l -o Size -q --bytes '{}' | tail -1", filename)],
    ).await?;
    let size_in_bytes: u64 = bytes_out.trim().parse().context("parse size")?;

    let sectors_out = sentryusb_shell::run(
        "bash", &["-c", &format!("sfdisk -l -o Sectors -q '{}' | tail -1", filename)],
    ).await?;
    let size_in_sectors: u64 = sectors_out.trim().parse().context("parse sectors")?;

    let sector_size = size_in_bytes / size_in_sectors;

    let start_out = sentryusb_shell::run(
        "bash", &["-c", &format!("sfdisk -l -o Start -q '{}' | tail -1", filename)],
    ).await?;
    let start_sector: u64 = start_out.trim().parse().context("parse start")?;

    Ok(start_sector * sector_size)
}

/// Release all loop devices and unmount all drive image mount points.
async fn release_all_images() {
    let _ = sentryusb_shell::run("bash", &["-c", "killall archiveloop 2>/dev/null"]).await;
    // Use the usb_gadget crate to disable
    let _ = sentryusb_gadget::disable();
    // /mnt/wraps stays in the list to drain any leftover mount from a
    // pre-migration install before purge_legacy_wraps_disk runs.
    for mount in &["/mnt/cam", "/mnt/music", "/mnt/lightshow", "/mnt/boombox", "/mnt/wraps"] {
        let _ = sentryusb_shell::run("umount", &["-d", mount]).await;
    }
    let _ = sentryusb_shell::run(
        "bash", &["-c", "umount -d /backingfiles/snapshots/snap*/mnt 2>/dev/null"],
    ).await;
}

/// Ensure exfat tools are available if needed.
async fn ensure_exfat_tools(use_exfat: bool, emitter: &SetupEmitter) -> Result<bool> {
    if !use_exfat {
        return Ok(false);
    }

    if !exfat_kernel_support().await {
        // Surface to the wizard log — a silent fallback would let the
        // user think they got an exFAT cam disk when they actually
        // got FAT32 (and FAT32's 4 GB per-file cap silently truncates
        // long Tesla clips).
        emitter.progress("WARNING: kernel does not support ExFAT — falling back to FAT32");
        return Ok(false);
    }

    // Install exfatprogs if needed
    if sentryusb_shell::run("which", &["mkfs.exfat"]).await.is_err() {
        if crate::apt::apt_install(
            |m| emitter.progress(m),
            &["exfatprogs"],
            Duration::from_secs(600),
        ).await.is_err() {
            emitter.progress("WARNING: could not install exfatprogs — falling back to FAT32");
            return Ok(false);
        }
    }

    Ok(true)
}

/// Ensure dosfstools is available.
async fn ensure_vfat_tools(emitter: &SetupEmitter) -> Result<()> {
    if sentryusb_shell::run("which", &["mkfs.vfat"]).await.is_err() {
        crate::apt::apt_install(
            |m| emitter.progress(m),
            &["dosfstools"],
            Duration::from_secs(600),
        ).await.context("failed to install dosfstools")?;
    }
    Ok(())
}

/// Create all disk images based on config settings. Returns true if any work was performed.
pub async fn create_disk_images(env: &SetupEnv, emitter: &SetupEmitter) -> Result<bool> {
    let use_exfat_cfg = env.get_bool("USE_EXFAT", false);

    // Calculate requested sizes first (before any heavy work) so we can
    // short-circuit when everything already matches.
    let sizes = requested_images(Path::new(BACKINGFILES), |key| env.get(key, "0"))?;

    // Reclaim the 4 GB the dedicated wraps disk used to occupy. Runs before
    // the all-match early exit so a pre-migration install gets cleaned up
    // even when the user hasn't changed any sizes.
    let legacy_wraps_path = format!("{}/wraps_disk.bin", BACKINGFILES);
    let legacy_wraps = Path::new(&legacy_wraps_path).exists();
    if legacy_wraps {
        emitter.progress("Removing legacy wraps disk image — using cam drive folders now...");
        let _ = sentryusb_shell::run("umount", &["-d", "/mnt/wraps"]).await;
        purge_legacy_wraps_disk();
    }

    // Without kernel exFAT the images are made FAT32, so a FAT32 image is
    // what this setting gives here and is not recreated on every run.
    let marker = Path::new(FILESYSTEM_CHANGE_MARKER);
    let recorded = std::fs::read_to_string(marker).ok();
    let reformat = change_is_to(recorded.as_deref(), use_exfat_cfg);
    let wanted_cfg = FsType::from_use_exfat(use_exfat_cfg && exfat_kernel_support().await);
    if all_images_match(&sizes, reformat.then_some(wanted_cfg)) && !legacy_wraps {
        for (name, _, _, filename) in &sizes {
            if let Some(found) = image_fs_type(filename).filter(|found| *found != wanted_cfg) {
                emitter.progress(&filesystem_note(name, found, wanted_cfg, false));
            }
        }
        finish_filesystem_change_locked(recorded, reformat).await;
        return Ok(false);
    }

    emitter.begin_phase("disk_images", "Disk images");
    emitter.progress("Creating disk images...");

    let use_exfat = ensure_exfat_tools(use_exfat_cfg, emitter).await?;
    ensure_vfat_tools(emitter).await?;

    // What the images will really be formatted as. When the exFAT tools
    // could not be installed either, FAT32 images are already what this run
    // would make.
    let wanted = FsType::from_use_exfat(use_exfat);
    if reformat && wanted != wanted_cfg && all_images_match(&sizes, Some(wanted)) && !legacy_wraps {
        emitter.progress("Drive images kept as FAT32.");
        finish_filesystem_change_locked(recorded, true).await;
        return Ok(false);
    }

    let fs_rule = reformat.then_some(wanted);
    for (name, _, size_kb, filename) in &sizes {
        if *size_kb == 0 || !filename.exists() {
            continue;
        }
        match image_fs_type(filename) {
            None => emitter.progress(&format!(
                "WARNING: could not read the filesystem type of the {} drive image — keeping it as it is",
                name,
            )),
            Some(found) if found != wanted => emitter.progress(&filesystem_note(
                name, found, wanted, !image_matches(filename, *size_kb, fs_rule),
            )),
            Some(_) => {}
        }
    }

    // Space check. teslausb auto-shrinks because it has no UI to ask
    // the user; we have a UI, so we reject explicitly with a clear
    // breakdown. The wizard pre-flight surfaces the same calculation
    // before submit (see verify::verify_disk_space). Never auto-delete
    // snapshots as a side effect of a settings change.
    let total_requested: u64 = sizes.iter().map(|(_, _, sz, _)| sz).sum();
    let available = available_space_kb().await.unwrap_or(0);
    if total_requested > available {
        let need_gb = (total_requested - available) / 1024 / 1024;
        let req_gb = total_requested / 1024 / 1024;
        let avail_gb = available / 1024 / 1024;
        bail!(
            "Disk images need {} GB but backingfiles has only {} GB free \
             (after safety reserve). Free at least {} GB by deleting \
             snapshots from the snapshot management page, then re-run setup.",
            req_gb, avail_gb, need_gb,
        );
    }

    // Release everything that might be using the images
    release_all_images().await;

    // Create/update each drive
    for (name, label, size_kb, filename) in &sizes {
        if image_matches(filename, *size_kb, fs_rule) {
            continue;
        }
        emitter.progress(&format!("Recreating {} drive ({}K)...", name, size_kb));
        create_drive(name, label, *size_kb, use_exfat, emitter).await?;
    }

    finish_filesystem_change_locked(recorded, reformat).await;
    emitter.progress("Disk image creation complete.");
    Ok(true)
}

fn filesystem_note(name: &str, found: FsType, wanted: FsType, recreated: bool) -> String {
    if recreated {
        format!("Filesystem type of the {} drive changes from {} to {}.", name, found.name(), wanted.name())
    } else {
        format!(
            "The {} drive stays {}: USE_EXFAT asks for {} but was not changed, so its footage is kept.",
            name, found.name(), wanted.name(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn image(dir: &Path, name: &str, mib: u64) {
        std::fs::File::create(dir.join(name)).unwrap().set_len(mib * 1024 * 1024).unwrap();
    }

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("sentryusb-images-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn boot_sector(fs: FsType) -> [u8; 512] {
        let mut sector = [0u8; 512];
        match fs {
            FsType::Exfat => sector[3..11].copy_from_slice(b"EXFAT   "),
            FsType::Fat32 => {
                sector[3..11].copy_from_slice(b"mkfs.fat");
                sector[82..90].copy_from_slice(b"FAT32   ");
            }
        }
        sector[510..512].copy_from_slice(&[0x55, 0xAA]);
        sector
    }

    /// An image laid out as `create_drive` leaves it: an MBR whose one
    /// partition starts at sector 2048, and that partition's boot sector.
    /// `fs: None` leaves the partition blank.
    fn formatted(dir: &Path, name: &str, mib: u64, fs: Option<FsType>) {
        let mut file = std::fs::File::create(dir.join(name)).unwrap();
        file.set_len(mib * 1024 * 1024).unwrap();
        let mut mbr = [0u8; 512];
        mbr[446 + 4] = if fs == Some(FsType::Exfat) { 0x07 } else { 0x0c };
        mbr[446 + 8..446 + 12].copy_from_slice(&2048u32.to_le_bytes());
        mbr[446 + 12..446 + 16].copy_from_slice(&((mib * 2048 - 2048) as u32).to_le_bytes());
        mbr[510..512].copy_from_slice(&[0x55, 0xAA]);
        file.write_all(&mbr).unwrap();
        if let Some(fs) = fs {
            file.seek(SeekFrom::Start(2048 * 512)).unwrap();
            file.write_all(&boot_sector(fs)).unwrap();
        }
    }

    fn cam(size: &'static str) -> impl Fn(&str) -> String {
        move |key: &str| if key == "CAM_SIZE" { size.to_string() } else { String::new() }
    }

    #[test]
    fn existing_images_at_the_requested_sizes_need_no_work() {
        let dir = scratch("sizes");
        image(&dir, "cam_disk.bin", 64);
        let fat = Some(FsType::Fat32);

        // A full drive is fine when the image is already there at that size.
        assert!(images_already_match_in(&dir, cam("64M"), fat));
        assert!(images_already_match_in(&dir, cam("64MB"), fat));
        // A different size means the image would be recreated.
        assert!(!images_already_match_in(&dir, cam("128M"), fat));
        // So does asking for an image that doesn't exist yet,
        assert!(!images_already_match_in(&dir, |key| if key == "MUSIC_SIZE" { "4G".into() } else { "64M".into() }, fat));
        // or having one that is no longer wanted.
        image(&dir, "music_disk.bin", 16);
        assert!(!images_already_match_in(&dir, cam("64M"), fat));
        std::fs::remove_file(dir.join("music_disk.bin")).unwrap();
        // A size that can't be read is left for the real check.
        assert!(!images_already_match_in(&dir, cam("lots"), fat));
        // The legacy wraps disk still has to be removed.
        image(&dir, "wraps_disk.bin", 1);
        assert!(!images_already_match_in(&dir, cam("64M"), fat));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_filesystem_type_is_read_from_the_image() {
        let dir = scratch("detect");
        formatted(&dir, "exfat.bin", 4, Some(FsType::Exfat));
        formatted(&dir, "fat32.bin", 4, Some(FsType::Fat32));
        formatted(&dir, "blank.bin", 4, None);
        image(&dir, "zeros.bin", 4);
        std::fs::write(dir.join("short.bin"), [0u8; 100]).unwrap();
        // A partition table that points past the end of the file.
        let mut mbr = [0u8; 512];
        mbr[446 + 4] = 0x07;
        mbr[446 + 8..446 + 12].copy_from_slice(&2048u32.to_le_bytes());
        mbr[510..512].copy_from_slice(&[0x55, 0xAA]);
        std::fs::write(dir.join("truncated.bin"), mbr).unwrap();
        // Formatted with no partition table at all.
        std::fs::write(dir.join("bare.bin"), boot_sector(FsType::Fat32)).unwrap();

        assert_eq!(image_fs_type(&dir.join("exfat.bin")), Some(FsType::Exfat));
        assert_eq!(image_fs_type(&dir.join("fat32.bin")), Some(FsType::Fat32));
        assert_eq!(image_fs_type(&dir.join("bare.bin")), Some(FsType::Fat32));
        for unreadable in ["blank.bin", "zeros.bin", "short.bin", "truncated.bin", "missing.bin"] {
            assert_eq!(image_fs_type(&dir.join(unreadable)), None, "{unreadable}");
        }

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_image_is_kept_only_with_the_requested_filesystem() {
        let dir = scratch("fstype");
        let kb = 64 * 1024;
        let file = dir.join("cam_disk.bin");

        // The same type keeps the image; the other type recreates it.
        formatted(&dir, "cam_disk.bin", 64, Some(FsType::Exfat));
        assert!(image_matches(&file, kb, Some(FsType::Exfat)));
        assert!(!image_matches(&file, kb, Some(FsType::Fat32)));
        formatted(&dir, "cam_disk.bin", 64, Some(FsType::Fat32));
        assert!(image_matches(&file, kb, Some(FsType::Fat32)));
        assert!(!image_matches(&file, kb, Some(FsType::Exfat)));
        // A size change still recreates it whatever it holds.
        assert!(!image_matches(&file, 2 * kb, Some(FsType::Fat32)));

        // A type that can't be read never costs the image.
        formatted(&dir, "cam_disk.bin", 64, None);
        assert!(image_matches(&file, kb, Some(FsType::Exfat)));
        assert!(image_matches(&file, kb, Some(FsType::Fat32)));

        // A removed drive is still a removed drive.
        assert!(!image_matches(&file, 0, Some(FsType::Fat32)));
        assert!(image_matches(&dir.join("music_disk.bin"), 0, Some(FsType::Exfat)));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_filesystem_change_is_work_for_the_preflight_too() {
        let dir = scratch("preflight");
        let sizes = |key: &str| match key {
            "CAM_SIZE" => "64M".to_string(),
            "MUSIC_SIZE" => "16M".to_string(),
            _ => String::new(),
        };
        formatted(&dir, "cam_disk.bin", 64, Some(FsType::Exfat));
        formatted(&dir, "music_disk.bin", 16, Some(FsType::Exfat));

        for wanted in [FsType::Exfat, FsType::Fat32] {
            // The answer the preflight gets is the one setup acts on.
            let images = requested_images(&dir, sizes).unwrap();
            assert_eq!(images_already_match_in(&dir, sizes, Some(wanted)), all_images_match(&images, Some(wanted)));
            assert_eq!(images_already_match_in(&dir, sizes, Some(wanted)), wanted == FsType::Exfat);
        }
        // One image of the other type is enough.
        formatted(&dir, "music_disk.bin", 16, Some(FsType::Fat32));
        assert!(!images_already_match_in(&dir, sizes, Some(FsType::Exfat)));
        assert!(!images_already_match_in(&dir, sizes, Some(FsType::Fat32)));
        assert!(images_already_match_in(&dir, sizes, None));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn fat32_images_made_because_exfat_was_unavailable_are_kept() {
        let dir = scratch("fallback");
        formatted(&dir, "cam_disk.bin", 64, Some(FsType::Fat32));

        // USE_EXFAT=true where exFAT can't be made asks for FAT32, which is
        // what the earlier run left behind: nothing to do, run after run.
        let (use_exfat_cfg, exfat_available) = (true, false);
        let wanted = FsType::from_use_exfat(use_exfat_cfg && exfat_available);
        assert_eq!(wanted, FsType::Fat32);
        assert!(images_already_match_in(&dir, cam("64M"), Some(wanted)));
        assert!(images_already_match_in(&dir, cam("64M"), Some(wanted)));
        // Once exFAT works the setting takes effect.
        assert!(!images_already_match_in(&dir, cam("64M"), Some(FsType::from_use_exfat(true))));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_drive_is_reformatted_only_after_a_save_changed_the_setting() {
        let dir = scratch("marker");
        let marker = dir.join("filesystem-change");

        assert!(!filesystem_change_pending_at(&marker, true));
        assert!(!filesystem_change_pending_at(&marker, false));

        for (before, after) in [
            (Some("true"), Some("true")),
            (None, Some("false")),
            (Some("false"), None),
            (None, None),
            (Some("true"), None),
            (Some("true"), Some("")),
            (Some("true"), Some("  ")),
        ] {
            assert!(record_filesystem_change_at(&marker, before, after, true).unwrap().is_none());
        }
        assert!(!marker.exists());

        assert!(record_filesystem_change_at(&marker, None, Some("true"), true).unwrap().is_some());
        assert!(filesystem_change_pending_at(&marker, true));
        assert!(!filesystem_change_pending_at(&marker, false));
        assert!(record_filesystem_change_at(&marker, Some("true"), Some("true"), true).unwrap().is_none());
        assert!(filesystem_change_pending_at(&marker, true));
        assert!(record_filesystem_change_at(&marker, Some("true"), None, true).unwrap().is_none());
        assert!(filesystem_change_pending_at(&marker, true));
        let back = record_filesystem_change_at(&marker, Some("true"), Some("false"), true).unwrap().unwrap();
        assert!(filesystem_change_pending_at(&marker, false));
        assert!(!filesystem_change_pending_at(&marker, true));
        back.undo();
        assert!(filesystem_change_pending_at(&marker, true));
        std::fs::remove_file(&marker).unwrap();
        record_filesystem_change_at(&marker, None, Some("true"), true).unwrap().unwrap().undo();
        assert!(!marker.exists());

        std::fs::write(&marker, "false").unwrap();
        let cleared = record_filesystem_change_at(&marker, Some("true"), None, true).unwrap().unwrap();
        assert!(!marker.exists());
        cleared.undo();
        assert!(filesystem_change_pending_at(&marker, false));
        assert!(record_filesystem_change_at(&marker, Some("false"), None, true).unwrap().is_none());
        assert!(record_filesystem_change_at(&marker, None, Some(""), true).unwrap().is_none());
        assert!(filesystem_change_pending_at(&marker, false));
        assert!(record_filesystem_change_at(&marker, Some("true"), Some("true"), true).unwrap().is_some());
        assert!(!marker.exists());

        std::fs::write(&marker, "yes").unwrap();
        assert!(!filesystem_change_pending_at(&marker, true));
        assert!(!filesystem_change_pending_at(&marker, false));

        let missing = dir.join("no-such-dir").join("filesystem-change");
        assert!(record_filesystem_change_at(&missing, None, Some("true"), false).unwrap().is_none());
        assert!(record_filesystem_change_at(&missing, None, Some("true"), true).is_err());

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_change_lock_is_held_until_dropped() {
        let dir = scratch("lock");
        let path = dir.join("change.lock");
        let held = lock_filesystem_change_at(&path).unwrap();
        let other = std::fs::File::open(&path).unwrap();
        assert!(other.try_lock().is_err());
        drop(held);
        assert!(other.try_lock().is_ok());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_mount_point_is_told_from_a_plain_directory() {
        let dir = scratch("mount");
        assert!(!is_own_filesystem(&dir));
        assert!(!is_own_filesystem(&dir.join("missing")));
        assert!(!is_own_filesystem(Path::new("/")));
        assert!(is_own_filesystem(Path::new("/proc")));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_run_clears_only_the_change_it_is_done_with() {
        let dir = scratch("finish");
        let marker = dir.join("filesystem-change");

        std::fs::write(&marker, "true").unwrap();
        finish_filesystem_change(&marker, Some("true"), true, Some(true));
        assert!(!marker.exists());
        std::fs::write(&marker, "yes").unwrap();
        finish_filesystem_change(&marker, Some("yes"), false, Some(true));
        assert!(!marker.exists());
        std::fs::write(&marker, "true").unwrap();
        finish_filesystem_change(&marker, Some("true"), false, Some(false));
        assert!(!marker.exists());
        std::fs::write(&marker, "true").unwrap();
        finish_filesystem_change(&marker, Some("true"), false, Some(true));
        assert!(filesystem_change_pending_at(&marker, true));
        std::fs::write(&marker, "false").unwrap();
        finish_filesystem_change(&marker, Some("true"), true, Some(false));
        assert!(filesystem_change_pending_at(&marker, false));
        finish_filesystem_change(&marker, None, false, Some(true));
        assert!(marker.exists());

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_drive_that_disagrees_with_an_unchanged_setting_is_kept() {
        let dir = scratch("unchanged");
        let kb = 64 * 1024;
        let file = dir.join("cam_disk.bin");

        formatted(&dir, "cam_disk.bin", 64, Some(FsType::Exfat));
        assert!(image_matches(&file, kb, None));
        assert!(images_already_match_in(&dir, cam("64M"), None));
        formatted(&dir, "cam_disk.bin", 64, Some(FsType::Fat32));
        assert!(image_matches(&file, kb, None));
        assert!(images_already_match_in(&dir, cam("64M"), None));
        assert!(!image_matches(&file, 2 * kb, None));
        assert!(!images_already_match_in(&dir, cam("128M"), None));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_preflight_sees_the_change_a_save_would_record() {
        let dir = scratch("after-save");
        let marker = dir.join("filesystem-change");

        assert!(!filesystem_change_after_save_at(&marker, Some(false), "false"));
        assert!(!filesystem_change_after_save_at(&marker, Some(true), "true"));
        assert!(filesystem_change_after_save_at(&marker, Some(false), "true"));
        assert!(filesystem_change_after_save_at(&marker, Some(true), "false"));
        assert!(!filesystem_change_after_save_at(&marker, Some(true), ""));
        assert!(!filesystem_change_after_save_at(&marker, Some(true), " "));
        std::fs::write(&marker, "true").unwrap();
        assert!(filesystem_change_after_save_at(&marker, Some(true), "true"));
        assert!(filesystem_change_after_save_at(&marker, None, "true"));
        assert!(!filesystem_change_after_save_at(&marker, None, "false"));
        assert!(!filesystem_change_after_save_at(&marker, Some(true), ""));
        std::fs::write(&marker, "false").unwrap();
        assert!(!filesystem_change_after_save_at(&marker, Some(true), ""));
        assert!(filesystem_change_after_save_at(&marker, Some(false), ""));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_setup_log_says_whether_a_drive_is_remade_or_kept() {
        assert_eq!(
            filesystem_note("cam", FsType::Exfat, FsType::Fat32, true),
            "Filesystem type of the cam drive changes from exFAT to FAT32.",
        );
        let kept = filesystem_note("cam", FsType::Exfat, FsType::Fat32, false);
        assert!(kept.starts_with("The cam drive stays exFAT"), "{kept}");
    }
}
