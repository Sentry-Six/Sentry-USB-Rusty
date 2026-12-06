//! Install from a file: an update zip uploaded through Settings.
//!
//! The owner hands someone a build as one zip (`tools/make-update-zip.py`
//! makes it, see BUILD.md). They upload it, see what is in it, and install
//! it; from there it behaves like any update. The zip, format 1:
//!
//! - `manifest.json`:
//!   `{"format": 1, "version": "2026.49.5d", "built_at": "<RFC 3339>",
//!   "commit": "…", "note": "…", "files": [{"name", "size", "sha256"}]}`.
//!   `files` lists every other entry of the zip, and nothing else.
//! - The programs, named like release assets, for one or more boards:
//!   `sentryusb-<board>`, `sentryusb-tesla-telemetry-<board>` and
//!   `sentryusb-ble-action-<board>` (`<board>` as in
//!   [`crate::update::detect_release_suffix`], for example `linux-arm64-a76`).
//! - `source.tar.gz`: the scripts and unit files that go with the programs,
//!   in one top folder like GitHub's source archive of a tag. The startup
//!   migration of a release downloads that archive; a build from a file has
//!   no tag, so the install keeps this one beside the programs
//!   ([`kept_source`]) until the migration has used it.
//!
//! Entries sit at the top level of the zip, as plain files. Anything else
//! (folders, links, a name not listed above, a size or checksum that differs
//! from the manifest) makes the whole zip invalid. Updates are not signed:
//! whoever can reach this API already has a root terminal in the web UI.
//!
//! The upload is streamed to the footage drive (or `/mutable` when that is
//! not mounted; never RAM, never the read-only root), checked there, and stays until it is
//! installed, discarded, replaced by another upload, or a day old. The
//! install itself is `update.rs`'s, reading from the zip instead of GitHub.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use serde::{Deserialize, Serialize};

use crate::release_download::{FetchError, Source};
use crate::router::AppState;

/// The manifest format this version installs.
const FORMAT: u64 = 1;
const MANIFEST_ENTRY: &str = "manifest.json";
/// The zip entry holding the scripts that go with the programs.
pub(crate) const SOURCE_ENTRY: &str = "source.tar.gz";
/// The programs of one board, main program first.
const PROGRAMS: [&str; 3] = ["sentryusb", "sentryusb-tesla-telemetry", "sentryusb-ble-action"];

/// A zip with every board is 60 to 160 MB.
const MAX_ZIP_BYTES: u64 = 512 * 1024 * 1024;
const MAX_PROGRAM_BYTES: u64 = 256 * 1024 * 1024;
const MAX_SOURCE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;
const MAX_ENTRIES: usize = 64;
const MAX_NOTE_CHARS: usize = 4000;
/// Left free on /mutable beyond the upload itself.
const FREE_RESERVE: u64 = 64 * 1024 * 1024;
/// An upload nobody installed is removed after this long.
const STALE_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

const PART_FILE: &str = "upload.part";
const ZIP_FILE: &str = "update.zip";
const RECORD_FILE: &str = "staged.json";

/// Held by an upload, a discard and an install, so the staged zip never
/// changes under any of them.
static STAGE: LazyLock<Arc<tokio::sync::Mutex<()>>> = LazyLock::new(Default::default);

/// Where an upload waits. The footage drive when it is mounted: `/mutable`
/// is a few hundred megabytes and a zip with every board would not fit.
/// `/mutable` otherwise, so a Pi whose footage drive is down can still take
/// a fix build for its own board.
fn stage_dir() -> PathBuf {
    stage_dir_in(Path::new("/backingfiles"), Path::new(sentryusb_config::mutable_dir()))
}

fn stage_dir_in(footage: &Path, mutable: &Path) -> PathBuf {
    use std::os::unix::fs::MetadataExt;
    // A separate filesystem from its parent means the drive is mounted there.
    let mounted = match (std::fs::metadata(footage), footage.parent().map(std::fs::metadata)) {
        (Ok(here), Some(Ok(parent))) => here.is_dir() && here.dev() != parent.dev(),
        _ => false,
    };
    if mounted { footage.join(".sentryusb-update-file") } else { mutable.join("sentryusb-update-file") }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Manifest {
    pub version: String,
    pub built_at: String,
    pub commit: String,
    pub note: String,
    pub files: Vec<ManifestFile>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct ManifestFile {
    pub name: String,
    pub size: u64,
    pub sha256: String,
}

/// Why an upload is not an update this Pi can install, as one sentence for
/// the person who uploaded it.
#[derive(Debug, PartialEq)]
pub(crate) struct Reject(pub String);

fn reject<T>(reason: impl Into<String>) -> Result<T, Reject> {
    Err(Reject(reason.into()))
}

/// A version an update file may carry: a release number, with or without
/// the leading `v`, as a developer build (`2026.49.5d`) or with a prerelease
/// suffix. Strict, because the version becomes part of file names and of the
/// startup migration's script.
pub fn valid_version(version: &str) -> bool {
    let rest = version.strip_prefix('v').unwrap_or(version);
    let (base, pre) = match rest.split_once('-') {
        Some((base, pre)) => (base, Some(pre)),
        None => (rest, None),
    };
    let numbers: Vec<&str> = base.split('.').collect();
    let digits = |part: &str| !part.is_empty() && part.len() <= 9 && part.bytes().all(|b| b.is_ascii_digit());
    version.len() <= 48
        && numbers.len() == 3
        && digits(numbers[0])
        && digits(numbers[1])
        && digits(numbers[2].strip_suffix('d').unwrap_or(numbers[2]))
        && pre.is_none_or(|pre| {
            !pre.is_empty() && pre.split('.').all(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric()))
        })
}

/// A name that is one plain file name: no folders, nothing hidden, nothing
/// a shell or a path would read differently.
fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && !name.starts_with(['.', '-'])
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// The board a program's file name is for: `sentryusb-ble-action-linux-armv7`
/// is the `sentryusb-ble-action` of `linux-armv7`.
fn program_board(name: &str) -> Option<(&'static str, &str)> {
    PROGRAMS.iter().find_map(|program| {
        let board = name.strip_prefix(program)?.strip_prefix('-')?;
        let valid = board.starts_with("linux-")
            && board.split('-').all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()));
        valid.then_some((*program, board))
    })
}

/// How one entry differs from what the manifest says about it.
#[derive(Debug, PartialEq)]
enum Mismatch {
    Missing,
    Damaged,
    TooLarge,
    WrongSize,
    Checksum,
}

impl Mismatch {
    fn of(&self, name: &str) -> String {
        let how = match self {
            Mismatch::Missing => "is missing",
            Mismatch::Damaged => "is damaged",
            Mismatch::TooLarge => "is larger than its manifest says",
            Mismatch::WrongSize => "isn't the size its manifest says",
            Mismatch::Checksum => "doesn't match its checksum",
        };
        format!("update file's copy of {name} {how}")
    }
}

enum CopyError {
    Entry(Mismatch),
    /// Writing what was read failed.
    Sink(std::io::Error),
}

/// Reads one entry to `sink`, stopping at the first byte past the size the
/// manifest declares, and compares its size and SHA-256 with the manifest.
fn copy_verified(
    archive: &mut zip::ZipArchive<std::fs::File>,
    name: &str,
    size: u64,
    sha256: &str,
    sink: &mut dyn FnMut(&[u8]) -> std::io::Result<()>,
) -> Result<(), CopyError> {
    let mut entry = archive.by_name(name).map_err(|_| CopyError::Entry(Mismatch::Missing))?;
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buffer = vec![0u8; 64 * 1024];
    let mut done: u64 = 0;
    loop {
        let read = entry.read(&mut buffer).map_err(|_| CopyError::Entry(Mismatch::Damaged))?;
        if read == 0 {
            break;
        }
        done += read as u64;
        if done > size {
            return Err(CopyError::Entry(Mismatch::TooLarge));
        }
        hash.update(&buffer[..read]);
        sink(&buffer[..read]).map_err(CopyError::Sink)?;
    }
    if done != size {
        return Err(CopyError::Entry(Mismatch::WrongSize));
    }
    if !hex::encode(hash.finish().as_ref()).eq_ignore_ascii_case(sha256) {
        return Err(CopyError::Entry(Mismatch::Checksum));
    }
    Ok(())
}

/// Unpacks one entry of a staged zip to `dest` for the installer, verified
/// against the manifest's size and checksum. `progress` hears bytes so far.
pub(crate) fn unpack_entry(
    zip: &Path,
    name: &str,
    size: u64,
    sha256: &str,
    dest: &Path,
    progress: &mut dyn FnMut(u64),
) -> Result<(), FetchError> {
    let gone = || FetchError::Upload("the uploaded update file can no longer be read".into());
    let mut archive = zip::ZipArchive::new(std::fs::File::open(zip).map_err(|_| gone())?).map_err(|_| gone())?;
    let local = |e: std::io::Error| FetchError::Local(format!("couldn't save {name} to {} ({e})", dest.display()));
    let mut file = std::fs::File::create(dest).map_err(local)?;
    let mut done: u64 = 0;
    copy_verified(&mut archive, name, size, sha256, &mut |bytes| {
        file.write_all(bytes)?;
        done += bytes.len() as u64;
        progress(done);
        Ok(())
    })
    .map_err(|e| match e {
        CopyError::Entry(mismatch) => FetchError::Upload(format!("the {}", mismatch.of(name))),
        CopyError::Sink(e) => local(e),
    })?;
    file.sync_all().map_err(local)
}

/// Checks a source archive read from stdin: one top folder holding plain
/// files and folders only, of a bounded size. What must be in it is for the
/// version being installed to say, not the one checking it.
const CHECK_SOURCE: &str = r#"import pathlib,sys,tarfile
count=total=0
top=None
with tarfile.open(fileobj=sys.stdin.buffer,mode='r|gz') as t:
 for m in t:
  parts=pathlib.PurePosixPath(m.name).parts
  if not parts or m.name.startswith('/') or '..' in parts: sys.exit('unsafe path')
  top=top or parts[0]
  if parts[0]!=top: sys.exit('more than one top folder')
  if not (m.isfile() or m.isdir()): sys.exit('not a plain file')
  if len(parts)==1 and not m.isdir(): sys.exit('file outside the top folder')
  count+=1;total+=m.size
  if count>5000 or total>64*1024*1024: sys.exit('too large')
if not count: sys.exit('empty')
"#;

/// Writes `setup/pi/apply-runtime-patches.sh` of a source archive to argv[2].
const EXTRACT_RUNTIME_PATCHES: &str = r#"import pathlib,sys,tarfile
with tarfile.open(sys.argv[1],'r:gz') as t:
 for m in t:
  if m.isfile() and pathlib.PurePosixPath(m.name).parts[1:]==('setup','pi','apply-runtime-patches.sh'):
   pathlib.Path(sys.argv[2]).write_bytes(t.extractfile(m).read());sys.exit(0)
sys.exit('the update file has no setup/pi/apply-runtime-patches.sh')
"#;

/// What a valid update zip holds, for the board asked about.
#[derive(Debug)]
pub(crate) struct Inspected {
    pub manifest: Manifest,
    /// The boards the zip has a main program for.
    pub boards: Vec<String>,
}

fn parse_manifest(bytes: &[u8]) -> Result<Manifest, Reject> {
    let unreadable = || Reject("This update file's manifest can't be read.".into());
    let value: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| unreadable())?;
    match value.get("format").and_then(|f| f.as_u64()) {
        Some(FORMAT) => {}
        Some(other) => return reject(format!("This update file uses format {other}, which this version of Sentry USB can't install.")),
        None => return Err(unreadable()),
    }
    let manifest: Manifest = serde_json::from_value(value).map_err(|_| unreadable())?;
    if !valid_version(&manifest.version) {
        return reject("This update file's version isn't a valid Sentry USB version.");
    }
    if manifest.built_at.len() > 40 || chrono::DateTime::parse_from_rfc3339(&manifest.built_at).is_err() {
        return reject("This update file's build date isn't a valid date.");
    }
    let plain = |text: &str| text.chars().all(|c| c.is_ascii_graphic());
    if manifest.commit.is_empty() || manifest.commit.len() > 64 || !plain(&manifest.commit) {
        return reject("This update file's commit isn't a valid commit.");
    }
    if manifest.note.chars().count() > MAX_NOTE_CHARS {
        return reject("This update file's note is too long.");
    }
    Ok(manifest)
}

/// Opens an update zip and checks it against the rules in the module
/// comment, for a Pi whose board is `board`. With `verify`, also reads every
/// file this Pi would install and compares it with its checksum, and checks
/// the source archive's contents; without, the installer does that as it
/// unpacks each file.
pub(crate) fn inspect(zip: &Path, board: &str, verify: bool) -> Result<Inspected, Reject> {
    const NOT_AN_UPDATE: &str = "This file isn't a Sentry USB update";
    let file = std::fs::File::open(zip).map_err(|_| Reject("The uploaded file can't be read on the Pi.".into()))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|_| Reject(format!("{NOT_AN_UPDATE}: it can't be read as a zip.")))?;
    if archive.len() > MAX_ENTRIES {
        return reject("This update file contains too many files.");
    }
    if archive.has_duplicate_names() {
        return reject("This update file contains the same file twice.");
    }

    // Every entry, by name and declared size, before anything is unpacked.
    let mut entries: BTreeMap<String, u64> = BTreeMap::new();
    for index in 0..archive.len() {
        let entry = archive.by_index_raw(index).map_err(|_| Reject(format!("{NOT_AN_UPDATE}: it can't be read as a zip.")))?;
        let name = match std::str::from_utf8(entry.name_raw()) {
            Ok(name) if safe_name(name) => name.to_string(),
            _ => return reject("This update file contains an entry with an unsafe name."),
        };
        let regular = entry.unix_mode().is_none_or(|mode| matches!(mode & 0o170000, 0 | 0o100000));
        if entry.is_dir() || entry.is_symlink() || entry.encrypted() || !regular {
            return reject(format!("This update file contains {name}, which isn't a plain file."));
        }
        if !matches!(entry.compression(), zip::CompressionMethod::Stored | zip::CompressionMethod::Deflated) {
            return reject(format!("This update file packs {name} in a way Sentry USB can't read."));
        }
        entries.insert(name, entry.size());
    }

    match entries.remove(MANIFEST_ENTRY) {
        None => return reject(format!("{NOT_AN_UPDATE}: it has no manifest.json.")),
        Some(size) if size > MAX_MANIFEST_BYTES => return reject("This update file's manifest can't be read."),
        Some(_) => {}
    }
    let mut manifest_bytes = Vec::new();
    archive
        .by_name(MANIFEST_ENTRY)
        .ok()
        .and_then(|entry| entry.take(MAX_MANIFEST_BYTES + 1).read_to_end(&mut manifest_bytes).ok())
        .filter(|read| *read as u64 <= MAX_MANIFEST_BYTES)
        .ok_or_else(|| Reject("This update file's manifest can't be read.".into()))?;
    let manifest = parse_manifest(&manifest_bytes)?;

    // The manifest and the zip must list exactly the same files.
    let mut listed: BTreeSet<&str> = BTreeSet::new();
    let mut boards: Vec<String> = Vec::new();
    for file in &manifest.files {
        let name = file.name.as_str();
        if !safe_name(name) {
            return reject("This update file's manifest lists a file with an unsafe name.");
        }
        let limit = match program_board(name) {
            Some((program, board)) => {
                if program == PROGRAMS[0] {
                    boards.push(board.to_string());
                }
                MAX_PROGRAM_BYTES
            }
            None if name == SOURCE_ENTRY => MAX_SOURCE_BYTES,
            None => return reject(format!("This update file contains {name}, which isn't part of a Sentry USB update.")),
        };
        if !listed.insert(name) {
            return reject(format!("This update file's manifest lists {name} twice."));
        }
        if file.sha256.len() != 64 || !file.sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
            return reject(format!("This update file's manifest has no valid checksum for {name}."));
        }
        if file.size == 0 || file.size > limit {
            return reject(format!("This update file's manifest gives {name} a size no Sentry USB file has."));
        }
        match entries.get(name) {
            None => return reject(format!("This update file is missing {name}, which its manifest lists.")),
            Some(size) if *size != file.size => return reject(format!("This {}.", Mismatch::WrongSize.of(name))),
            Some(_) => {}
        }
    }
    if let Some(extra) = entries.keys().find(|name| !listed.contains(name.as_str())) {
        return reject(format!("This update file contains {extra}, which its manifest doesn't list."));
    }
    if !listed.contains(SOURCE_ENTRY) {
        return reject("This update file is missing source.tar.gz, the scripts that go with its programs.");
    }
    if !boards.iter().any(|b| b == board) {
        return reject(format!("This update file has no build for this Pi's board ({board})."));
    }

    if verify {
        for file in installed_files(&manifest, board) {
            let mismatch = |e: CopyError| match e {
                CopyError::Entry(mismatch) => Reject(format!("This {}.", mismatch.of(&file.name))),
                CopyError::Sink(_) => Reject("This update file's scripts (source.tar.gz) couldn't be checked on the Pi.".into()),
            };
            if file.name == SOURCE_ENTRY {
                check_source(&mut archive, file).map_err(mismatch)??;
            } else {
                copy_verified(&mut archive, &file.name, file.size, &file.sha256, &mut |_| Ok(())).map_err(mismatch)?;
            }
        }
    }
    Ok(Inspected { manifest, boards })
}

/// Verifies the source archive against its checksum while a Python check
/// reads the same bytes for unsafe members.
fn check_source(archive: &mut zip::ZipArchive<std::fs::File>, file: &ManifestFile) -> Result<Result<(), Reject>, CopyError> {
    use std::process::{Command, Stdio};
    let mut child = Command::new("python3")
        .args(["-c", CHECK_SOURCE])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(CopyError::Sink)?;
    let mut stdin = child.stdin.take();
    let copied = copy_verified(archive, &file.name, file.size, &file.sha256, &mut |bytes| {
        // The check may stop reading early; its exit status is the verdict.
        if stdin.as_mut().is_some_and(|pipe| pipe.write_all(bytes).is_err()) {
            stdin = None;
        }
        Ok(())
    });
    drop(stdin);
    let status = child.wait();
    copied?;
    Ok(match status {
        Ok(status) if status.success() => Ok(()),
        Ok(_) => reject("This update file's scripts (source.tar.gz) aren't a valid Sentry USB source archive."),
        Err(e) => return Err(CopyError::Sink(e)),
    })
}

/// The manifest's files a Pi of `board` installs: its programs, then the source.
fn installed_files<'a>(manifest: &'a Manifest, board: &str) -> Vec<&'a ManifestFile> {
    let wanted: Vec<String> = PROGRAMS.iter().map(|p| format!("{p}-{board}")).chain([SOURCE_ENTRY.to_string()]).collect();
    wanted.iter().filter_map(|name| manifest.files.iter().find(|f| &f.name == name)).collect()
}

/// A validated upload waiting to be installed, as kept in `staged.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Record {
    /// Unix seconds.
    uploaded_at: i64,
    zip_size: u64,
    board: String,
    boards: Vec<String>,
    manifest: Manifest,
}

impl Record {
    /// What the UI shows before the install: the upload's answer, and
    /// `staged` in the status.
    fn summary(&self, installed: &str) -> serde_json::Value {
        let manifest = &self.manifest;
        serde_json::json!({
            "version": manifest.version,
            "developer_build": crate::update::is_developer_build(&manifest.version),
            "built_at": manifest.built_at,
            "commit": manifest.commit,
            "note": manifest.note,
            "installed_version": installed,
            "newer_than_installed": crate::update::is_version_newer(&manifest.version, installed),
            "board": self.board,
            // Both are true of every upload that was accepted; one that
            // fails either is refused with the reason instead.
            "has_board_build": true,
            "checksums_ok": true,
            "boards": self.boards,
            "files": installed_files(manifest, &self.board).iter()
                .map(|f| serde_json::json!({"name": f.name, "size": f.size}))
                .collect::<Vec<_>>(),
            "size": self.zip_size,
            "uploaded_at": chrono::DateTime::from_timestamp(self.uploaded_at, 0)
                .map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)),
        })
    }
}

fn clear(dir: &Path) {
    for name in [RECORD_FILE, ZIP_FILE, PART_FILE] {
        let _ = std::fs::remove_file(dir.join(name));
    }
    let _ = std::fs::remove_dir(dir);
}

fn stale(uploaded_at: i64, now: i64) -> bool {
    now.saturating_sub(uploaded_at) > STALE_AFTER.as_secs() as i64
}

/// The staged upload, if there is a whole one that is not stale.
fn load_record(dir: &Path, now: i64) -> Option<Record> {
    let record: Record = serde_json::from_slice(&std::fs::read(dir.join(RECORD_FILE)).ok()?).ok()?;
    let zip = std::fs::metadata(dir.join(ZIP_FILE)).ok()?;
    (zip.is_file() && zip.len() == record.zip_size && !stale(record.uploaded_at, now)).then_some(record)
}

/// Removes what no upload in progress owns: a part file left by an upload
/// that never finished, and a staged upload that is stale or incomplete.
/// Call with the stage lock held.
fn tidy(dir: &Path, now: i64) {
    let _ = std::fs::remove_file(dir.join(PART_FILE));
    if load_record(dir, now).is_none() {
        clear(dir);
    }
}

/// Tidies the staging folder at startup and every hour after.
pub(crate) fn spawn_housekeeping() {
    tokio::spawn(async {
        loop {
            if let Ok(_lock) = STAGE.clone().try_lock_owned() {
                let _ = tokio::task::spawn_blocking(|| tidy(&stage_dir(), chrono::Utc::now().timestamp())).await;
            }
            tokio::time::sleep(Duration::from_secs(60 * 60)).await;
        }
    });
}

fn free_bytes(path: &Path) -> Option<u64> {
    let path = std::ffi::CString::new(path.to_str()?).ok()?;
    // SAFETY: `statvfs` initializes this zeroed struct on a successful return.
    let mut buf: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: `path` is a valid C string and `buf` a valid statvfs to fill.
    if unsafe { libc::statvfs(path.as_ptr(), &mut buf) } != 0 {
        return None;
    }
    Some((buf.f_bavail as u64).saturating_mul(buf.f_frsize as u64))
}

type Refusal = (StatusCode, String);

/// Streams an upload to `dir`, checks it, and makes it the staged upload.
/// Whatever was staged before is gone as soon as this starts.
async fn receive(
    dir: &Path,
    board: &str,
    declared: Option<u64>,
    body: axum::body::Body,
    free: fn(&Path) -> Option<u64>,
) -> Result<Record, Refusal> {
    use futures_util::StreamExt;
    use tokio::io::AsyncWriteExt;

    let megabytes = |bytes: u64| bytes.div_ceil(1024 * 1024);
    let too_large = || (StatusCode::PAYLOAD_TOO_LARGE, format!("This file is too large to be a Sentry USB update (the limit is {} MB).", megabytes(MAX_ZIP_BYTES)));
    let declared = declared.ok_or((StatusCode::LENGTH_REQUIRED, "The upload didn't say how large the file is.".to_string()))?;
    if declared == 0 {
        return Err((StatusCode::BAD_REQUEST, "This file is empty.".into()));
    }
    if declared > MAX_ZIP_BYTES {
        return Err(too_large());
    }

    let storage = |e: std::io::Error| (StatusCode::INTERNAL_SERVER_ERROR, format!("Couldn't save the upload on the Pi ({e})."));
    {
        let dir = dir.to_path_buf();
        tokio::task::spawn_blocking(move || {
            clear(&dir);
            std::fs::create_dir_all(&dir)
        })
        .await
        .map_err(|e| storage(std::io::Error::other(e)))?
        .map_err(storage)?;
    }
    let needed = declared + FREE_RESERVE;
    let part = dir.join(PART_FILE);
    let written = async {
        match free(dir) {
            Some(available) if available < needed => {
                return Err((
                    StatusCode::INSUFFICIENT_STORAGE,
                    format!("The Pi doesn't have room for this file: it needs {} MB free and has {} MB.", megabytes(needed), available / (1024 * 1024)),
                ));
            }
            Some(_) => {}
            None => return Err(storage(std::io::Error::other("free space unknown"))),
        }
        let mut file = tokio::fs::File::create(&part).await.map_err(storage)?;
        let mut stream = body.into_data_stream();
        let mut received: u64 = 0;
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|_| (StatusCode::BAD_REQUEST, "The upload was interrupted before the whole file arrived.".to_string()))?;
            received += chunk.len() as u64;
            if received > declared {
                return Err(too_large());
            }
            file.write_all(&chunk).await.map_err(storage)?;
        }
        if received != declared {
            return Err((StatusCode::BAD_REQUEST, "The upload was interrupted before the whole file arrived.".to_string()));
        }
        file.sync_all().await.map_err(storage)
    };
    let checked = match written.await {
        Ok(()) => {
            let (zip, board) = (part.clone(), board.to_string());
            match tokio::task::spawn_blocking(move || inspect(&zip, &board, true)).await {
                Ok(Ok(inspected)) => Ok(inspected),
                Ok(Err(Reject(reason))) => Err((StatusCode::BAD_REQUEST, reason)),
                Err(e) => Err(storage(std::io::Error::other(e))),
            }
        }
        Err(refusal) => Err(refusal),
    };
    let inspected = match checked {
        Ok(inspected) => inspected,
        Err(refusal) => {
            let _ = tokio::fs::remove_file(&part).await;
            let _ = tokio::fs::remove_dir(dir).await;
            return Err(refusal);
        }
    };

    let record = Record {
        uploaded_at: chrono::Utc::now().timestamp(),
        zip_size: declared,
        board: board.to_string(),
        boards: inspected.boards,
        manifest: inspected.manifest,
    };
    // The record goes last: without it there is no staged upload.
    let saved = (|| -> std::io::Result<()> {
        std::fs::rename(&part, dir.join(ZIP_FILE))?;
        let temporary = dir.join(format!("{RECORD_FILE}.tmp"));
        std::fs::write(&temporary, serde_json::to_vec(&record)?)?;
        std::fs::rename(&temporary, dir.join(RECORD_FILE))
    })();
    if let Err(e) = saved {
        clear(dir);
        return Err(storage(e));
    }
    Ok(record)
}

fn refused((status, reason): Refusal) -> (StatusCode, Json<serde_json::Value>) {
    crate::json_error(status, &reason)
}

const INSTALLING: &str = "An update is being installed.";
const UPLOADING: &str = "Another update file is being uploaded.";

/// POST /api/system/update-file: the zip as the request body. Answers with
/// what is in it, or the reason it can't be installed.
pub async fn upload(
    State(_s): State<AppState>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> (StatusCode, Json<serde_json::Value>) {
    if crate::update::update_running() {
        return crate::json_error(StatusCode::CONFLICT, INSTALLING);
    }
    let Ok(_lock) = STAGE.clone().try_lock_owned() else {
        return crate::json_error(StatusCode::CONFLICT, UPLOADING);
    };
    let board = match crate::update::detect_release_suffix().await {
        Ok(board) => board,
        Err(e) => return crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &format!("Couldn't work out which build this Pi needs ({e}).")),
    };
    let declared = headers
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok());
    match receive(&stage_dir(), &board, declared, body, free_bytes).await {
        Ok(record) => (StatusCode::OK, Json(record.summary(&crate::update::read_current_version()))),
        Err(refusal) => refused(refusal),
    }
}

/// GET /api/system/update-file: `{"staged": …}`, the upload waiting to be
/// installed as the upload answered it, or null.
pub async fn status(State(_s): State<AppState>) -> (StatusCode, Json<serde_json::Value>) {
    let lock = STAGE.clone().try_lock_owned().ok();
    let record = tokio::task::spawn_blocking(move || {
        let (dir, now) = (stage_dir(), chrono::Utc::now().timestamp());
        // An upload or an install owns the folder while it holds the lock.
        if lock.is_some() {
            tidy(&dir, now);
        }
        load_record(&dir, now)
    })
    .await
    .ok()
    .flatten();
    let staged = record.map(|r| r.summary(&crate::update::read_current_version()));
    (StatusCode::OK, Json(serde_json::json!({"staged": staged})))
}

/// DELETE /api/system/update-file: discards the staged upload.
pub async fn discard(State(_s): State<AppState>) -> (StatusCode, Json<serde_json::Value>) {
    if crate::update::update_running() {
        return crate::json_error(StatusCode::CONFLICT, INSTALLING);
    }
    let Ok(_lock) = STAGE.clone().try_lock_owned() else {
        return crate::json_error(StatusCode::CONFLICT, UPLOADING);
    };
    let _ = tokio::task::spawn_blocking(|| clear(&stage_dir())).await;
    crate::json_ok()
}

/// POST /api/system/update-file/install: installs the staged upload the way
/// POST /api/system/update installs a release, and reboots.
pub async fn install(State(s): State<AppState>) -> (StatusCode, Json<serde_json::Value>) {
    if crate::update::update_running() {
        return crate::json_error(StatusCode::CONFLICT, "Update already in progress");
    }
    let Ok(lock) = STAGE.clone().try_lock_owned() else {
        return crate::json_error(StatusCode::CONFLICT, UPLOADING);
    };
    const NOTHING_STAGED: &str = "No update file is waiting to be installed. Upload one first.";
    let dir = stage_dir();
    let now = chrono::Utc::now().timestamp();
    if tokio::task::spawn_blocking(move || load_record(&stage_dir(), now)).await.ok().flatten().is_none() {
        return crate::json_error(StatusCode::NOT_FOUND, NOTHING_STAGED);
    }
    let board = match crate::update::detect_release_suffix().await {
        Ok(board) => board,
        Err(e) => return crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &format!("Couldn't work out which build this Pi needs ({e}).")),
    };
    let staged = tokio::task::spawn_blocking(move || Staged::open(&dir, &board, now)).await;
    let mut staged = match staged {
        Ok(Ok(Some(staged))) => staged,
        Ok(Ok(None)) => return crate::json_error(StatusCode::NOT_FOUND, NOTHING_STAGED),
        Ok(Err(Reject(reason))) => return crate::json_error(StatusCode::BAD_REQUEST, &reason),
        Err(e) => return crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    staged.lock = Some(lock);
    crate::update::start_install(&s.hub, crate::update::Origin::File(staged)).await
}

/// The staged upload an install reads its files from.
pub(crate) struct Staged {
    dir: PathBuf,
    manifest: Manifest,
    /// The stage lock, kept for as long as the install runs.
    #[allow(dead_code)]
    lock: Option<tokio::sync::OwnedMutexGuard<()>>,
}

impl Staged {
    /// The staged upload in `dir`, checked again for `board` (the installer
    /// verifies each file's checksum as it unpacks it).
    fn open(dir: &Path, board: &str, now: i64) -> Result<Option<Staged>, Reject> {
        if load_record(dir, now).is_none() {
            return Ok(None);
        }
        let inspected = inspect(&dir.join(ZIP_FILE), board, false)?;
        Ok(Some(Staged { dir: dir.to_path_buf(), manifest: inspected.manifest, lock: None }))
    }

    pub(crate) fn version(&self) -> &str {
        &self.manifest.version
    }

    /// Where the installer reads `name` from, or `None` when the zip has no
    /// such file.
    pub(crate) fn source(&self, name: &str) -> Option<Source> {
        let file = self.manifest.files.iter().find(|f| f.name == name)?;
        Some(Source::zip_entry(&self.dir.join(ZIP_FILE), name, file.size, &file.sha256))
    }

    /// Removes the upload once it is installed.
    pub(crate) fn discard(&self) {
        clear(&self.dir);
    }
}

const KEPT_SOURCE_PREFIX: &str = "update-file-source-";
const KEPT_SOURCE_SUFFIX: &str = ".tar.gz";

/// Where the install of `version` from a file keeps the zip's
/// `source.tar.gz` for the startup migration, in `opt` (`/opt/sentryusb`).
/// `None` for a version no update file can carry.
pub fn kept_source(opt: &Path, version: &str) -> Option<PathBuf> {
    valid_version(version).then(|| opt.join(format!("{KEPT_SOURCE_PREFIX}{version}{KEPT_SOURCE_SUFFIX}")))
}

/// Removes every kept source in `opt`: once the migration has used it, or
/// when another install replaces it.
pub fn remove_kept_sources(opt: &Path) {
    let Ok(entries) = std::fs::read_dir(opt) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with(KEPT_SOURCE_PREFIX) && name.ends_with(KEPT_SOURCE_SUFFIX) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Makes the unpacked `source.tar.gz` at `staged` the kept source of
/// `version`, and lets the startup migration run again for that version: a
/// second build with the same number brings its own scripts.
pub(crate) fn keep_source(opt: &Path, staged: &Path, version: &str) -> std::io::Result<PathBuf> {
    let kept = kept_source(opt, version).ok_or_else(|| std::io::Error::other("invalid version"))?;
    remove_kept_sources(opt);
    std::fs::rename(staged, &kept)?;
    match std::fs::remove_file(opt.join(format!(".migrated-{version}"))) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(kept),
    }
}

/// Writes the runtime-patches helper carried by a kept source to `dest`.
pub(crate) async fn extract_runtime_patches(source: &Path, dest: &Path) -> anyhow::Result<String> {
    let (source, dest) = (source.to_string_lossy(), dest.to_string_lossy());
    sentryusb_shell::run_with_timeout(Duration::from_secs(20), "python3", &["-c", EXTRACT_RUNTIME_PATCHES, &source, &dest]).await
}

/// Update zips for tests, here and in the installer's.
#[cfg(test)]
pub(crate) mod testing {
    use super::*;
    use std::process::Command;

    pub(crate) const BOARD: &str = "linux-arm64-a76";

    /// A stand-in for a program: runs, and says in `--help` that it can
    /// refresh the archive scripts, as the installer looks for.
    pub(crate) fn fake_program(label: &str) -> String {
        format!(
            "#!/bin/sh\n# {label}\ncase \"$1\" in\n  --help) echo 'Usage: {label} [refresh-archive-scripts]' ;;\n  \
             refresh-archive-scripts) echo {label} > \"$(dirname \"$0\")/refreshed\" ;;\nesac\n"
        )
    }

    /// A folder of the three programs for each of `boards`, named like
    /// release assets.
    pub(crate) fn programs(dir: &Path, boards: &[&str], label: &str) -> PathBuf {
        let folder = dir.join("programs");
        std::fs::create_dir_all(&folder).unwrap();
        for board in boards {
            for program in PROGRAMS {
                std::fs::write(folder.join(format!("{program}-{board}")), fake_program(&format!("{program} {label}"))).unwrap();
            }
        }
        folder
    }

    /// A small source tree whose runtime-patches helper only leaves a mark,
    /// for tests that run what they install.
    pub(crate) fn fake_source(dir: &Path) -> PathBuf {
        let tree = dir.join("source");
        std::fs::create_dir_all(tree.join("run")).unwrap();
        std::fs::create_dir_all(tree.join("setup/pi")).unwrap();
        std::fs::write(tree.join("run/archiveloop"), "#!/bin/bash\n# archiveloop from the update file\n").unwrap();
        std::fs::write(
            tree.join("setup/pi/apply-runtime-patches.sh"),
            "#!/bin/bash\n# helper from the update file\necho applied > \"$(dirname \"$0\")/patches-applied\"\n",
        )
        .unwrap();
        tree
    }

    /// Runs `tools/make-update-zip.py` and returns the zip it reports.
    pub(crate) fn tool(args: &[&str]) -> Result<PathBuf, String> {
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tools/make-update-zip.py");
        let output = Command::new("python3").arg("-I").arg(script).args(args).output().unwrap();
        if output.status.success() {
            Ok(PathBuf::from(String::from_utf8(output.stdout).unwrap().trim()))
        } else {
            Err(String::from_utf8_lossy(&output.stderr).into_owned())
        }
    }

    /// A zip made by the tool from fake programs for `boards`, with the fake
    /// source tree.
    pub(crate) fn tool_zip(dir: &Path, boards: &[&str], version: &str) -> PathBuf {
        let programs = programs(dir, boards, version);
        let source = fake_source(dir);
        tool(&[
            "--programs", programs.to_str().unwrap(), "--source", source.to_str().unwrap(),
            "--version", version, "--note", "Possible fix for the Wi-Fi drop", "--commit", "b5341f24da3d",
            "--built-at", "2026-12-06T18:04:00Z", "--out", dir.join("out").to_str().unwrap(), "--skip-program-check",
        ])
        .unwrap()
    }

    pub(crate) fn plenty(_: &Path) -> Option<u64> {
        Some(u64::MAX)
    }

    /// Uploads `zip` into `stage` the way the route does and opens it for
    /// an install.
    pub(crate) async fn stage(stage: &Path, zip: &Path) -> Staged {
        let bytes = std::fs::read(zip).unwrap();
        receive(stage, BOARD, Some(bytes.len() as u64), axum::body::Body::from(bytes), plenty).await.unwrap();
        Staged::open(stage, BOARD, chrono::Utc::now().timestamp()).unwrap().unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::testing::*;
    use super::*;

    #[test]
    fn uploads_wait_on_the_footage_drive_only_when_it_is_mounted() {
        let dir = tempfile::tempdir().unwrap();
        let (footage, mutable) = (dir.path().join("backingfiles"), dir.path().join("mutable"));
        // Missing, or a plain folder on the same filesystem: not mounted.
        assert_eq!(stage_dir_in(&footage, &mutable), mutable.join("sentryusb-update-file"));
        std::fs::create_dir(&footage).unwrap();
        assert_eq!(stage_dir_in(&footage, &mutable), mutable.join("sentryusb-update-file"));
        // A different filesystem from its parent counts as mounted.
        if cfg!(target_os = "macos") || cfg!(target_os = "linux") {
            let dev = Path::new("/dev");
            assert_eq!(stage_dir_in(dev, &mutable), dev.join(".sentryusb-update-file"));
        }
    }
    use std::io::Write;

    const A53: &str = "linux-arm64-a53";

    fn sha256(bytes: &[u8]) -> String {
        hex::encode(ring::digest::digest(&ring::digest::SHA256, bytes).as_ref())
    }

    /// A source archive with one top folder; `extra` is Python adding members to `t`.
    fn source_archive(dir: &Path, extra: &str) -> Vec<u8> {
        let path = dir.join(format!("source-{}.tar.gz", rand::random::<u32>()));
        let script = format!(
            "import io,sys,tarfile\nwith tarfile.open(sys.argv[1],'w:gz') as t:\n \
             def add(name,data=b'#!/bin/bash\\ntrue\\n'):\n  m=tarfile.TarInfo(name);m.size=len(data);t.addfile(m,io.BytesIO(data))\n \
             top=tarfile.TarInfo('sentryusb-1.2.3');top.type=tarfile.DIRTYPE;t.addfile(top)\n \
             add('sentryusb-1.2.3/run/archiveloop');add('sentryusb-1.2.3/setup/pi/apply-runtime-patches.sh')\n{extra}\n"
        );
        assert!(std::process::Command::new("python3").args(["-c", &script]).arg(&path).status().unwrap().success());
        std::fs::read(path).unwrap()
    }

    /// The files of a complete update for the a76 and a53 boards.
    fn files(dir: &Path) -> Vec<(String, Vec<u8>)> {
        let mut files = Vec::new();
        for board in [BOARD, A53] {
            for program in PROGRAMS {
                files.push((format!("{program}-{board}"), fake_program(&format!("{program} {board}")).into_bytes()));
            }
        }
        files.push((SOURCE_ENTRY.to_string(), source_archive(dir, "")));
        files
    }

    fn manifest(files: &[(String, Vec<u8>)]) -> serde_json::Value {
        serde_json::json!({
            "format": 1, "version": "2026.49.5d", "built_at": "2026-12-06T18:04:00Z",
            "commit": "b5341f24da3d", "note": "Possible fix",
            "files": files.iter().map(|(name, bytes)| serde_json::json!({
                "name": name, "size": bytes.len(), "sha256": sha256(bytes),
            })).collect::<Vec<_>>(),
        })
    }

    /// Writes a zip of `files`, plus `manifest` when given.
    fn write_zip(dir: &Path, manifest: Option<&serde_json::Value>, files: &[(String, Vec<u8>)]) -> PathBuf {
        let path = dir.join(format!("update-{}.zip", rand::random::<u32>()));
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        if let Some(manifest) = manifest {
            zip.start_file(MANIFEST_ENTRY, options).unwrap();
            zip.write_all(&serde_json::to_vec(manifest).unwrap()).unwrap();
        }
        for (name, bytes) in files {
            zip.start_file(name.as_str(), options).unwrap();
            zip.write_all(bytes).unwrap();
        }
        zip.finish().unwrap();
        path
    }

    fn refusal(zip: &Path) -> String {
        inspect(zip, BOARD, true).unwrap_err().0
    }

    #[test]
    fn versions_an_update_file_may_carry() {
        for version in ["2026.49.5d", "v2026.49.5d", "2026.49.5", "v2026.49.5", "v3.28.0-beta.1", "0.0.1"] {
            assert!(valid_version(version), "{version}");
            assert!(crate::update::parse_semver(version).is_some(), "{version}");
        }
        for version in [
            "", "dev", "unknown", "2026.49", "2026.49.5.1", "2026.49.d", "2026.49.5dd", "2026.49d.5", "2026.49.5-",
            "2026.49.5 ", " 2026.49.5", "2026.49.5\n", "2026.49.5/../x", "2026.49.5;reboot", "2026.49.5-a_b",
            "$(reboot).1.2", "V2026.49.5", "2026.49.99999999999",
        ] {
            assert!(!valid_version(version), "{version:?}");
        }
        // The kept source's name is built from the version.
        assert_eq!(
            kept_source(Path::new("/opt/sentryusb"), "2026.49.5d").unwrap(),
            Path::new("/opt/sentryusb/update-file-source-2026.49.5d.tar.gz")
        );
        assert!(kept_source(Path::new("/opt/sentryusb"), "../../etc/x").is_none());
    }

    #[test]
    fn program_names_say_which_board_they_are_for() {
        assert_eq!(program_board("sentryusb-linux-arm64-a76"), Some(("sentryusb", "linux-arm64-a76")));
        assert_eq!(program_board("sentryusb-tesla-telemetry-linux-armv7"), Some(("sentryusb-tesla-telemetry", "linux-armv7")));
        assert_eq!(program_board("sentryusb-ble-action-linux-amd64"), Some(("sentryusb-ble-action", "linux-amd64")));
        for name in ["sentryusb", "sentryusb-", "sentryusb-windows-amd64", "sentryusb-linux-", "sentryusb-linux-ARM", "sentryusb-disk-reader-linux-amd64", "evil.sh"] {
            assert_eq!(program_board(name), None, "{name}");
        }
    }

    #[test]
    fn a_complete_zip_is_accepted_for_a_board_it_has_a_build_for() {
        let dir = tempfile::tempdir().unwrap();
        let files = files(dir.path());
        let zip = write_zip(dir.path(), Some(&manifest(&files)), &files);
        let inspected = inspect(&zip, BOARD, true).unwrap();
        assert_eq!(inspected.manifest.version, "2026.49.5d");
        assert_eq!(inspected.manifest.note, "Possible fix");
        assert_eq!(inspected.boards, [BOARD, A53]);
        let installs: Vec<&str> = installed_files(&inspected.manifest, A53).iter().map(|f| f.name.as_str()).collect();
        assert_eq!(installs, [
            "sentryusb-linux-arm64-a53", "sentryusb-tesla-telemetry-linux-arm64-a53",
            "sentryusb-ble-action-linux-arm64-a53", "source.tar.gz",
        ]);
        assert_eq!(inspect(&zip, "linux-armv7", true).unwrap_err().0, "This update file has no build for this Pi's board (linux-armv7).");
        // A build without the two companion programs is still a build.
        let main_only: Vec<_> = files.iter().filter(|(name, _)| name == "sentryusb-linux-arm64-a76" || name == SOURCE_ENTRY).cloned().collect();
        let zip = write_zip(dir.path(), Some(&manifest(&main_only)), &main_only);
        assert_eq!(inspect(&zip, BOARD, true).unwrap().boards, [BOARD]);
        assert_eq!(inspect(&zip, A53, true).unwrap_err().0, "This update file has no build for this Pi's board (linux-arm64-a53).");
    }

    #[test]
    fn a_file_that_is_not_an_update_is_refused_with_the_reason() {
        let dir = tempfile::tempdir().unwrap();
        let files = files(dir.path());
        let good = manifest(&files);
        let with = |change: &dyn Fn(&mut serde_json::Value)| {
            let mut manifest = good.clone();
            change(&mut manifest);
            refusal(&write_zip(dir.path(), Some(&manifest), &files))
        };

        let not_a_zip = dir.path().join("notes.txt");
        std::fs::write(&not_a_zip, "not a zip at all").unwrap();
        assert_eq!(refusal(&not_a_zip), "This file isn't a Sentry USB update: it can't be read as a zip.");
        assert_eq!(refusal(&write_zip(dir.path(), None, &files)), "This file isn't a Sentry USB update: it has no manifest.json.");

        assert_eq!(with(&|m| m["format"] = 2.into()), "This update file uses format 2, which this version of Sentry USB can't install.");
        assert_eq!(with(&|m| m["format"] = "1".into()), "This update file's manifest can't be read.");
        assert_eq!(with(&|m| { m.as_object_mut().unwrap().remove("note"); }), "This update file's manifest can't be read.");
        for version in ["latest", "2026.49", "2026.49.5d; reboot", "../2026.49.5"] {
            assert_eq!(with(&|m| m["version"] = version.into()), "This update file's version isn't a valid Sentry USB version.");
        }
        assert_eq!(with(&|m| m["built_at"] = "yesterday".into()), "This update file's build date isn't a valid date.");
        assert_eq!(with(&|m| m["commit"] = "".into()), "This update file's commit isn't a valid commit.");
        assert_eq!(with(&|m| m["note"] = "x".repeat(MAX_NOTE_CHARS + 1).into()), "This update file's note is too long.");

        // The manifest and the zip must agree, file for file.
        assert_eq!(
            with(&|m| { m["files"].as_array_mut().unwrap().remove(1); }),
            "This update file contains sentryusb-tesla-telemetry-linux-arm64-a76, which its manifest doesn't list."
        );
        assert_eq!(
            with(&|m| m["files"].as_array_mut().unwrap().push(serde_json::json!({"name": "sentryusb-linux-armv7", "size": 4, "sha256": "0".repeat(64)}))),
            "This update file is missing sentryusb-linux-armv7, which its manifest lists."
        );
        assert_eq!(
            with(&|m| { let first = m["files"][0].clone(); m["files"].as_array_mut().unwrap().push(first); }),
            "This update file's manifest lists sentryusb-linux-arm64-a76 twice."
        );
        assert_eq!(
            with(&|m| m["files"][0]["sha256"] = "0".repeat(64).into()),
            "This update file's copy of sentryusb-linux-arm64-a76 doesn't match its checksum."
        );
        assert_eq!(
            with(&|m| m["files"][0]["sha256"] = "abc".into()),
            "This update file's manifest has no valid checksum for sentryusb-linux-arm64-a76."
        );
        assert_eq!(
            with(&|m| m["files"][0]["size"] = 7.into()),
            "This update file's copy of sentryusb-linux-arm64-a76 isn't the size its manifest says."
        );
        assert_eq!(
            with(&|m| m["files"][0]["size"] = (MAX_PROGRAM_BYTES + 1).into()),
            "This update file's manifest gives sentryusb-linux-arm64-a76 a size no Sentry USB file has."
        );
        // A mismatch in another board's programs is found by the Pi it is for.
        assert!(inspect(&write_zip(dir.path(), Some(&{ let mut m = good.clone(); m["files"][3]["sha256"] = "0".repeat(64).into(); m }), &files), BOARD, true).is_ok());

        // Files an update has no place for.
        let mut extra = files.clone();
        extra.push(("install.sh".into(), b"#!/bin/sh\n".to_vec()));
        assert_eq!(
            refusal(&write_zip(dir.path(), Some(&manifest(&extra)), &extra)),
            "This update file contains install.sh, which isn't part of a Sentry USB update."
        );
        let no_source: Vec<_> = files.iter().filter(|(name, _)| name != SOURCE_ENTRY).cloned().collect();
        assert_eq!(
            refusal(&write_zip(dir.path(), Some(&manifest(&no_source)), &no_source)),
            "This update file is missing source.tar.gz, the scripts that go with its programs."
        );
        let many: Vec<_> = (0..MAX_ENTRIES).map(|i| (format!("sentryusb-linux-b{i}"), b"x".to_vec())).collect();
        assert_eq!(refusal(&write_zip(dir.path(), Some(&manifest(&many)), &many)), "This update file contains too many files.");
    }

    #[test]
    fn entries_with_unsafe_names_or_that_are_not_plain_files_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let files = files(dir.path());
        for name in [
            "../sentryusb-linux-arm64-a76", "/opt/sentryusb/sentryusb", "bin/sentryusb-linux-arm64-a76",
            "..\\sentryusb-linux-arm64-a76", "C:sentryusb", ".hidden", "-rf", "sentryusb linux", "sentryusb\u{202e}",
        ] {
            let mut hostile = files.clone();
            hostile.push((name.to_string(), b"x".to_vec()));
            // Whether or not the manifest goes along with it.
            for listed in [&files, &hostile] {
                assert_eq!(
                    refusal(&write_zip(dir.path(), Some(&manifest(listed)), &hostile)),
                    "This update file contains an entry with an unsafe name.",
                    "{name:?}"
                );
            }
        }
        assert_eq!(
            with_manifest_name(dir.path(), &files, "../../etc/cron.d/x"),
            "This update file's manifest lists a file with an unsafe name."
        );

        let options = zip::write::SimpleFileOptions::default();
        let special = |add: &dyn Fn(&mut zip::ZipWriter<std::fs::File>)| {
            let path = dir.path().join(format!("special-{}.zip", rand::random::<u32>()));
            let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
            zip.start_file(MANIFEST_ENTRY, options).unwrap();
            zip.write_all(&serde_json::to_vec(&manifest(&files)).unwrap()).unwrap();
            for (name, bytes) in files.iter().skip(1) {
                zip.start_file(name.as_str(), options).unwrap();
                zip.write_all(bytes).unwrap();
            }
            add(&mut zip);
            zip.finish().unwrap();
            refusal(&path)
        };
        // The main program as a link to something already on the Pi.
        assert_eq!(
            special(&|zip| zip.add_symlink("sentryusb-linux-arm64-a76", "/bin/sh", options).unwrap()),
            "This update file contains sentryusb-linux-arm64-a76, which isn't a plain file."
        );
        // The same for any other kind of special file (here a FIFO).
        let fifo = write_zip(dir.path(), Some(&manifest(&files)), &files);
        patch_headers(&fifo, "sentryusb-linux-arm64-a76", None, Some((0o010644u32 << 16).to_le_bytes()));
        assert_eq!(refusal(&fifo), "This update file contains sentryusb-linux-arm64-a76, which isn't a plain file.");
        // A folder is named with a trailing slash, which no entry may have.
        assert_eq!(
            special(&|zip| zip.add_directory("sentryusb-linux-arm64-a76", options).unwrap()),
            "This update file contains an entry with an unsafe name."
        );
    }

    fn with_manifest_name(dir: &Path, files: &[(String, Vec<u8>)], name: &str) -> String {
        let mut manifest = manifest(files);
        manifest["files"][0]["name"] = name.into();
        refusal(&write_zip(dir, Some(&manifest), files))
    }

    /// Rewrites what a zip says about `name`: the unpacked size in its local
    /// header and in the central directory, and/or the central directory's
    /// external attributes (the Unix file type and mode).
    fn patch_headers(zip: &Path, name: &str, size: Option<u32>, attributes: Option<[u8; 4]>) {
        let mut bytes = std::fs::read(zip).unwrap();
        let mut patched = 0;
        for (signature, size_at, name_at, central) in [(*b"PK\x03\x04", 22, 30, false), (*b"PK\x01\x02", 24, 46, true)] {
            let mut at = 0;
            while let Some(found) = bytes[at..].windows(4).position(|w| w == signature).map(|p| p + at) {
                if bytes.get(found + name_at..found + name_at + name.len()) == Some(name.as_bytes()) {
                    if let Some(size) = size {
                        bytes[found + size_at..found + size_at + 4].copy_from_slice(&size.to_le_bytes());
                    }
                    if let (Some(attributes), true) = (attributes, central) {
                        bytes[found + 38..found + 42].copy_from_slice(&attributes);
                    }
                    patched += 1;
                }
                at = found + 4;
            }
        }
        assert_eq!(patched, 2);
        std::fs::write(zip, bytes).unwrap();
    }

    #[test]
    fn an_entry_that_unpacks_to_more_than_it_declares_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let mut files = files(dir.path());
        // 4 MB of zeros packs to a few kB: declared as 100 bytes everywhere.
        let small = vec![0u8; 100];
        files[0].1 = small.clone();
        let manifest = manifest(&files);
        files[0].1 = vec![0u8; 4 * 1024 * 1024];
        let zip = write_zip(dir.path(), Some(&manifest), &files);
        patch_headers(&zip, "sentryusb-linux-arm64-a76", Some(100), None);
        // The zip reader itself gives up at the declared size; `copy_verified`
        // would stop there too if a reader ever did not.
        assert_eq!(refusal(&zip), "This update file's copy of sentryusb-linux-arm64-a76 is damaged.");
        // Nothing past the declared size reaches the installer either.
        let dest = dir.path().join("unpacked");
        let error = unpack_entry(&zip, "sentryusb-linux-arm64-a76", 100, &sha256(&small), &dest, &mut |_| {}).unwrap_err();
        assert!(matches!(error, FetchError::Upload(_)), "{error:?}");
        assert!(std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0) <= 64 * 1024 + 100);
    }

    #[test]
    fn a_source_archive_with_links_or_paths_outside_its_folder_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        const INVALID: &str = "This update file's scripts (source.tar.gz) aren't a valid Sentry USB source archive.";
        for extra in [
            " m=tarfile.TarInfo('sentryusb-1.2.3/run/remountfs_rw');m.type=tarfile.SYMTYPE;m.linkname='/bin/sh';t.addfile(m)",
            " m=tarfile.TarInfo('sentryusb-1.2.3/run/x');m.type=tarfile.LNKTYPE;m.linkname='sentryusb-1.2.3/run/archiveloop';t.addfile(m)",
            " add('sentryusb-1.2.3/../../etc/cron.d/x')",
            " add('/etc/cron.d/x')",
            " add('other-top/run/archiveloop')",
            " m=tarfile.TarInfo('sentryusb-1.2.3/dev');m.type=tarfile.CHRTYPE;t.addfile(m)",
        ] {
            let mut files = files(dir.path());
            files.last_mut().unwrap().1 = source_archive(dir.path(), extra);
            assert_eq!(refusal(&write_zip(dir.path(), Some(&manifest(&files)), &files)), INVALID, "{extra}");
        }
        let mut files = files(dir.path());
        files.last_mut().unwrap().1 = b"not gzip".to_vec();
        assert_eq!(refusal(&write_zip(dir.path(), Some(&manifest(&files)), &files)), INVALID);
        // The installer's own check on unpacking does not look inside it.
        assert!(inspect(&write_zip(dir.path(), Some(&manifest(&files)), &files), BOARD, false).is_ok());
    }

    #[test]
    fn unpacking_writes_the_file_only_when_it_matches_the_manifest() {
        let dir = tempfile::tempdir().unwrap();
        let files = files(dir.path());
        let zip = write_zip(dir.path(), Some(&manifest(&files)), &files);
        let (name, bytes) = &files[0];
        let dest = dir.path().join("unpacked");
        let mut seen = 0;
        unpack_entry(&zip, name, bytes.len() as u64, &sha256(bytes), &dest, &mut |done| seen = done).unwrap();
        assert_eq!(&std::fs::read(&dest).unwrap(), bytes);
        assert_eq!(seen, bytes.len() as u64);

        let error = unpack_entry(&zip, name, bytes.len() as u64, &"0".repeat(64), &dest, &mut |_| {}).unwrap_err();
        assert_eq!(
            error.sentence(),
            "The update file's copy of sentryusb-linux-arm64-a76 doesn't match its checksum. Upload the file again."
        );
        let error = unpack_entry(&zip, "sentryusb-linux-armv7", 4, &"0".repeat(64), &dest, &mut |_| {}).unwrap_err();
        assert_eq!(error.sentence(), "The update file's copy of sentryusb-linux-armv7 is missing. Upload the file again.");
        let error = unpack_entry(&dir.path().join("gone.zip"), name, 4, &"0".repeat(64), &dest, &mut |_| {}).unwrap_err();
        assert_eq!(error.sentence(), "The uploaded update file can no longer be read. Upload the file again.");
    }

    async fn send(stage: &Path, bytes: Vec<u8>) -> Result<Record, Refusal> {
        receive(stage, BOARD, Some(bytes.len() as u64), axum::body::Body::from(bytes), plenty).await
    }

    #[tokio::test]
    async fn a_zip_made_by_the_tool_uploads_and_is_shown_before_it_is_installed() {
        let dir = tempfile::tempdir().unwrap();
        // The real source tree, as a build made for someone carries it.
        let programs = programs(dir.path(), &[BOARD, A53, "linux-armv7"], "2026.49.5d");
        let zip = tool(&[
            "--programs", programs.to_str().unwrap(), "--version", "2026.49.5d",
            "--note", "Possible fix for the Wi-Fi drop", "--commit", "b5341f24da3d",
            "--built-at", "2026-12-06T18:04:00Z", "--out", dir.path().join("out").to_str().unwrap(), "--skip-program-check",
        ])
        .unwrap();
        assert_eq!(zip.file_name().unwrap(), "sentryusb-update-2026.49.5d.zip");
        let bytes = std::fs::read(&zip).unwrap();

        let stage = dir.path().join("mutable/sentryusb-update-file");
        let record = send(&stage, bytes.clone()).await.unwrap();
        let summary = record.summary("v2026.49.4");
        assert_eq!(summary["version"], "2026.49.5d");
        assert_eq!(summary["developer_build"], true);
        assert_eq!(summary["built_at"], "2026-12-06T18:04:00Z");
        assert_eq!(summary["commit"], "b5341f24da3d");
        assert_eq!(summary["note"], "Possible fix for the Wi-Fi drop");
        assert_eq!(summary["installed_version"], "v2026.49.4");
        assert_eq!(summary["newer_than_installed"], true);
        assert_eq!(summary["board"], BOARD);
        assert_eq!(summary["has_board_build"], true);
        assert_eq!(summary["checksums_ok"], true);
        assert_eq!(summary["boards"], serde_json::json!([A53, BOARD, "linux-armv7"]));
        let names: Vec<&str> = summary["files"].as_array().unwrap().iter().map(|f| f["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["sentryusb-linux-arm64-a76", "sentryusb-tesla-telemetry-linux-arm64-a76", "sentryusb-ble-action-linux-arm64-a76", "source.tar.gz"]);
        assert_eq!(summary["size"], bytes.len());
        assert!(summary["uploaded_at"].as_str().unwrap().ends_with('Z'));
        // Against the official release of its number it is the older one.
        assert_eq!(record.summary("v2026.49.5")["newer_than_installed"], false);

        // It is still there after a page reload, and only it.
        let now = chrono::Utc::now().timestamp();
        assert_eq!(load_record(&stage, now).unwrap().manifest, record.manifest);
        let mut left: Vec<_> = std::fs::read_dir(&stage).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        left.sort();
        assert_eq!(left, [RECORD_FILE, ZIP_FILE]);
        assert_eq!(std::fs::read(stage.join(ZIP_FILE)).unwrap(), bytes);

        // The real source archive carries what the migration installs.
        let staged = Staged::open(&stage, BOARD, now).unwrap().unwrap();
        assert_eq!(staged.version(), "2026.49.5d");
        let kept = dir.path().join("source.tar.gz");
        crate::release_download::download(&staged.source(SOURCE_ENTRY).unwrap(), &kept, &|_| {}, &mut |_, _| {}).await.unwrap();
        let listing = std::process::Command::new("tar").arg("-tzf").arg(&kept).output().unwrap();
        let listing = String::from_utf8(listing.stdout).unwrap();
        for member in ["run/archiveloop", "setup/pi/envsetup.sh", "setup/pi/apply-runtime-patches.sh", "server/ble/sentryusb-ble.py",
            "pi-gen-sources/00-sentryusb-tweaks/files/sentryusb-pick-binary"] {
            assert!(listing.lines().any(|line| line == format!("sentryusb-2026.49.5d/{member}")), "{member}");
        }
        assert!(staged.source("sentryusb-linux-amd64").is_none());

        // Installed: nothing of the upload stays.
        staged.discard();
        assert!(!stage.exists());
        assert!(Staged::open(&stage, BOARD, now).unwrap().is_none());
    }

    #[tokio::test]
    async fn one_upload_is_staged_at_a_time_and_a_refused_one_leaves_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let stage = dir.path().join("sentryusb-update-file");
        let first = std::fs::read(tool_zip(&dir.path().join("a"), &[BOARD], "2026.49.5d")).unwrap();
        let second = std::fs::read(tool_zip(&dir.path().join("b"), &[BOARD], "2026.49.6d")).unwrap();
        let now = chrono::Utc::now().timestamp();

        send(&stage, first.clone()).await.unwrap();
        assert_eq!(send(&stage, second).await.unwrap().manifest.version, "2026.49.6d");
        assert_eq!(load_record(&stage, now).unwrap().manifest.version, "2026.49.6d");

        // A new upload replaces the staged one even when it is refused.
        let (status, reason) = send(&stage, b"this is not a zip".to_vec()).await.unwrap_err();
        assert_eq!((status, reason.as_str()), (StatusCode::BAD_REQUEST, "This file isn't a Sentry USB update: it can't be read as a zip."));
        assert!(!stage.exists());

        let other_board = std::fs::read(tool_zip(&dir.path().join("c"), &[A53], "2026.49.5d")).unwrap();
        let (status, reason) = send(&stage, other_board).await.unwrap_err();
        assert_eq!((status, reason.as_str()), (StatusCode::BAD_REQUEST, "This update file has no build for this Pi's board (linux-arm64-a76)."));
        assert!(!stage.exists());

        // The body must be the length it declares, and there must be room for it.
        let body = || axum::body::Body::from(first.clone());
        let length = first.len() as u64;
        let (status, reason) = receive(&stage, BOARD, None, body(), plenty).await.unwrap_err();
        assert_eq!((status, reason.as_str()), (StatusCode::LENGTH_REQUIRED, "The upload didn't say how large the file is."));
        let (status, reason) = receive(&stage, BOARD, Some(0), axum::body::Body::empty(), plenty).await.unwrap_err();
        assert_eq!((status, reason.as_str()), (StatusCode::BAD_REQUEST, "This file is empty."));
        let (status, reason) = receive(&stage, BOARD, Some(MAX_ZIP_BYTES + 1), body(), plenty).await.unwrap_err();
        assert_eq!((status, reason.as_str()), (StatusCode::PAYLOAD_TOO_LARGE, "This file is too large to be a Sentry USB update (the limit is 512 MB)."));
        let (status, reason) = receive(&stage, BOARD, Some(length + 10), body(), plenty).await.unwrap_err();
        assert_eq!((status, reason.as_str()), (StatusCode::BAD_REQUEST, "The upload was interrupted before the whole file arrived."));
        let (status, _) = receive(&stage, BOARD, Some(length - 10), body(), plenty).await.unwrap_err();
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
        let (status, reason) = receive(&stage, BOARD, Some(200 * 1024 * 1024), body(), |_| Some(100 * 1024 * 1024)).await.unwrap_err();
        assert_eq!((status, reason.as_str()), (StatusCode::INSUFFICIENT_STORAGE, "The Pi doesn't have room for this file: it needs 264 MB free and has 100 MB."));
        assert!(!stage.exists(), "nothing is left behind by a refused upload");
    }

    #[tokio::test]
    async fn a_stale_or_broken_staged_upload_is_tidied_away() {
        let dir = tempfile::tempdir().unwrap();
        let stage = dir.path().join("sentryusb-update-file");
        let zip = std::fs::read(tool_zip(dir.path(), &[BOARD], "2026.49.5d")).unwrap();
        let uploaded = send(&stage, zip.clone()).await.unwrap().uploaded_at;

        // An upload that never finished leaves a part file; the staged one stays.
        std::fs::write(stage.join(PART_FILE), b"half").unwrap();
        tidy(&stage, uploaded + 60);
        assert!(!stage.join(PART_FILE).exists());
        assert!(load_record(&stage, uploaded + 60).is_some());
        // A clock set back since the upload does not make it stale.
        assert!(load_record(&stage, uploaded - 3600).is_some());

        // A day on, it is gone.
        let later = uploaded + STALE_AFTER.as_secs() as i64 + 1;
        assert!(load_record(&stage, later).is_none());
        assert!(Staged::open(&stage, BOARD, later).unwrap().is_none());
        tidy(&stage, later);
        assert!(!stage.exists());

        // A zip that is no longer the one the record describes is not staged.
        send(&stage, zip).await.unwrap();
        std::fs::write(stage.join(ZIP_FILE), b"truncated").unwrap();
        assert!(load_record(&stage, uploaded).is_none());
        tidy(&stage, uploaded);
        assert!(!stage.exists());
        // Nothing staged, nothing to tidy.
        tidy(&stage, uploaded);
    }

    #[test]
    fn keeping_a_source_replaces_the_last_one_and_lets_the_migration_run_again() {
        let dir = tempfile::tempdir().unwrap();
        let opt = dir.path();
        std::fs::write(opt.join("update-file-source-2026.49.4d.tar.gz"), "older build").unwrap();
        std::fs::write(opt.join(".migrated-2026.49.5d"), "migrated\n").unwrap();
        std::fs::write(opt.join(".migrated-v2026.49.4"), "migrated\n").unwrap();
        std::fs::write(opt.join("auto-update-source.tar.gz"), "automatic update's").unwrap();
        std::fs::write(opt.join(".update-file-source.new"), "this build").unwrap();

        let kept = keep_source(opt, &opt.join(".update-file-source.new"), "2026.49.5d").unwrap();
        assert_eq!(kept, kept_source(opt, "2026.49.5d").unwrap());
        assert_eq!(std::fs::read_to_string(&kept).unwrap(), "this build");
        assert!(!opt.join("update-file-source-2026.49.4d.tar.gz").exists());
        // The same number installed a second time migrates a second time.
        assert!(!opt.join(".migrated-2026.49.5d").exists());
        assert!(opt.join(".migrated-v2026.49.4").exists());
        assert!(opt.join("auto-update-source.tar.gz").exists());

        remove_kept_sources(opt);
        assert!(!kept.exists());
        assert!(opt.join("auto-update-source.tar.gz").exists());
    }
}
