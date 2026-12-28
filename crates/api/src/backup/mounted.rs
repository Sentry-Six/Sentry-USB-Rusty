//! The dated SQLite companion on mounted archives. All share I/O runs on
//! blocking threads under the same mount lock as the archive scripts.
use flate2::write::GzDecoder;
use ring::digest::{Context, SHA256};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use tracing::warn;

#[derive(Debug, PartialEq)]
struct Receipt {
    size: u64,
    sha256: String,
}

impl Receipt {
    fn stamp(&self, key: &str) -> String {
        format!("{key} {} {}\n", self.size, self.sha256)
    }
}

fn open_regular(path: &Path, direct: bool) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    let flags = libc::O_NOFOLLOW | libc::O_NONBLOCK;
    #[cfg(target_os = "linux")]
    let flags = flags | if direct { libc::O_DIRECT } else { 0 };
    #[cfg(not(target_os = "linux"))]
    let _ = direct;
    options.custom_flags(flags);
    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("expected a regular drive backup"));
    }
    Ok(file)
}

// Keep only the SQLite header while the decoder verifies the gzip trailer.
#[derive(Default)]
struct Header {
    prefix: Vec<u8>,
    bytes: u64,
}

impl Write for Header {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.prefix
            .extend_from_slice(&data[..data.len().min(16 - self.prefix.len())]);
        self.bytes += data.len() as u64;
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

// A buffered CIFS re-read may just return the writer's own pages. Use
// aligned direct reads right through the (usually unaligned) gzip tail.
// A transport error must not authorize replacing an otherwise good file.
fn scan(mut file: File, check_gzip: bool) -> io::Result<Option<Receipt>> {
    #[repr(align(4096))]
    struct Block([u8; 128 * 1024]);
    let mut block = Block([0; 128 * 1024]);
    let size = file.metadata()?.len();
    if size == 0 {
        return Ok(None);
    }
    let mut remaining = size;
    let mut digest = Context::new(&SHA256);
    let mut decoder = check_gzip.then(|| GzDecoder::new(Header::default()));
    while remaining != 0 {
        let n = file.read(&mut block.0)?;
        if n as u64 != remaining.min(block.0.len() as u64) {
            return Err(io::Error::other("short or changing archive read"));
        }
        let bytes = &block.0[..n];
        digest.update(bytes);
        if let Some(gz) = &mut decoder {
            if gz.write_all(bytes).is_err() {
                return Ok(None);
            }
        }
        remaining -= n as u64;
    }
    if file.metadata()?.len() != size {
        return Err(io::Error::other("drive backup changed during read"));
    }
    if let Some(gz) = decoder {
        let Ok(header) = gz.finish() else {
            return Ok(None);
        };
        if header.prefix != b"SQLite format 3\0" || header.bytes < 512 || header.bytes % 512 != 0 {
            return Ok(None);
        }
    }
    Ok(Some(Receipt {
        size,
        sha256: hex::encode(digest.finish().as_ref()),
    }))
}

// Create exclusively beside the destination. A stopped job can leave a
// partial file behind, so never reuse a predictable name on the share.
struct Staged(PathBuf);

impl Staged {
    fn create(dir: &Path, mode: u32) -> io::Result<(Self, File)> {
        let path = dir.join(format!(".drive-backup-{:032x}.tmp", rand::random::<u128>()));
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .open(&path)?;
        Ok((Self(path), file))
    }
}

impl Drop for Staged {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn save_stamp(stamp: &Path, contents: &str) -> io::Result<()> {
    let dir = stamp
        .parent()
        .ok_or_else(|| io::Error::other("missing stamp directory"))?;
    let (tmp, mut file) = Staged::create(dir, 0o600)?;
    file.write_all(contents.as_bytes())?;
    file.sync_all()?;
    drop(file);
    fs::rename(&tmp.0, stamp)?;
    File::open(dir)?.sync_all()
}

pub(super) fn current(dest: &Path, stamp: &Path, key: &str, saved: &str) -> io::Result<bool> {
    let valid = check_existing(dest, stamp, key, saved)?;
    if !valid {
        // The old marker must not outlive positive evidence of loss, even
        // if the replacement database cannot be exported on this visit.
        revoke(stamp, key)?;
    }
    Ok(valid)
}

fn revoke(stamp: &Path, key: &str) -> io::Result<()> {
    let saved = match fs::read_to_string(stamp) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        other => other?,
    };
    if same_day(&saved, key) {
        fs::remove_file(stamp)?;
        let dir = stamp
            .parent()
            .ok_or_else(|| io::Error::other("missing stamp directory"))?;
        File::open(dir)?.sync_all()?;
    }
    Ok(())
}

pub(super) fn same_day(saved: &str, key: &str) -> bool {
    saved.trim() == key || saved.starts_with(&format!("{key} "))
}

fn check_existing(dest: &Path, stamp: &Path, key: &str, saved: &str) -> io::Result<bool> {
    let file = match open_regular(dest, true) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    };
    // A pre-upgrade stamp has only a date and location. Validate its
    // actual stream once before trusting a digest for later visits.
    let legacy = saved.trim() == key;
    let Some(receipt) = scan(file, legacy)? else {
        return Ok(false);
    };
    if legacy {
        save_stamp(stamp, &receipt.stamp(key))?;
        return Ok(true);
    }
    Ok(receipt.stamp(key).trim() == saved.trim())
}

fn matches(path: &Path, expected: &Receipt) -> io::Result<bool> {
    let file = open_regular(path, true)?;
    if file.metadata()?.len() != expected.size {
        return Ok(false);
    }
    Ok(scan(file, false)?.as_ref() == Some(expected))
}

pub(super) fn publish(source: &Path, dest: &Path, stamp: &Path, key: &str) -> io::Result<()> {
    publish_checked(source, dest, stamp, key, matches)
}

fn publish_checked(
    source: &Path,
    dest: &Path,
    stamp: &Path,
    key: &str,
    mut verify: impl FnMut(&Path, &Receipt) -> io::Result<bool>,
) -> io::Result<()> {
    let expected = scan(open_regular(source, false)?, true)?
        .ok_or_else(|| io::Error::other("invalid local drive database gzip"))?;
    let dir = dest
        .parent()
        .ok_or_else(|| io::Error::other("missing backup directory"))?;
    fs::create_dir_all(dir)?;
    if !fs::symlink_metadata(dir)?.is_dir() {
        return Err(io::Error::other("invalid backup directory"));
    }
    match fs::symlink_metadata(dest) {
        Ok(m) if !m.is_file() => return Err(io::Error::other("invalid drive backup target")),
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }

    // Only a content mismatch permits a single re-copy of this exact
    // export. Do not loop on lost connectivity or an uncertain rename.
    for attempt in 1..=2 {
        let mut input = open_regular(source, false)?;
        // A private 0600 scratch file could lock out a separate NAS reader.
        let mode = input.metadata()?.permissions().mode() & 0o777;
        let (tmp, mut output) = Staged::create(dir, mode)?;
        let n = io::copy(&mut input, &mut output)?;
        // create(2) masks the requested mode. Restore missing read bits only
        // when needed, since some shares do not support permission changes.
        let created = output.metadata()?.permissions().mode() & 0o777;
        let readers = mode & 0o444;
        if created & readers != readers {
            output.set_permissions(fs::Permissions::from_mode(created | readers))?;
        }
        // Surface deferred write errors on the original writing handle.
        output.sync_all()?;
        drop(output);
        if n == expected.size && verify(&tmp.0, &expected)? {
            // Invalidate today's receipt even on a forced replacement.
            revoke(stamp, key)?;
            fs::rename(&tmp.0, dest)?;
            if verify(dest, &expected)? {
                return save_stamp(stamp, &expected.stamp(key));
            }
        }
        warn!("[backup] drive DB readback mismatch, attempt={attempt}");
    }
    Err(io::Error::other("drive DB readback mismatch after retry"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compression, write::GzEncoder};
    use std::io::{Seek, SeekFrom};

    const KEY: &str = "2000-01-02 archive";

    struct Fixture {
        _dir: tempfile::TempDir,
        src: PathBuf,
        dest: PathBuf,
        stamp: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let db = dir.path().join("test.db");
            let src = dir.path().join("export.gz");
            let dest = dir.path().join("backups/test.db.gz");
            let stamp = dir.path().join("stamp");
            rusqlite::Connection::open(&db)
                .unwrap()
                .execute_batch(
                    "CREATE TABLE probe(x); INSERT INTO probe VALUES(randomblob(275123));",
                )
                .unwrap();
            let mut gzip = GzEncoder::new(File::create(&src).unwrap(), Compression::fast());
            io::copy(&mut File::open(db).unwrap(), &mut gzip).unwrap();
            gzip.finish().unwrap();
            Self {
                _dir: dir,
                src,
                dest,
                stamp,
            }
        }

        fn publish(&self) -> io::Result<()> {
            publish(&self.src, &self.dest, &self.stamp, KEY)
        }

        fn current(&self) -> bool {
            let saved = fs::read_to_string(&self.stamp).unwrap();
            assert!(same_day(&saved, KEY));
            current(&self.dest, &self.stamp, KEY, &saved).unwrap()
        }
    }

    fn damage(path: &Path) -> io::Result<()> {
        let mut file = File::options().write(true).open(path)?;
        file.seek(SeekFrom::Start(131072))?;
        file.write_all(&[0; 32768])?;
        file.sync_all()
    }

    #[test]
    fn recheck_detects_missing_truncated_and_same_length_damage() {
        let f = Fixture::new();
        fs::set_permissions(&f.src, fs::Permissions::from_mode(0o640)).unwrap();
        f.publish().unwrap();
        assert_eq!(
            fs::metadata(&f.dest).unwrap().permissions().mode() & 0o777,
            0o640
        );
        assert!(f.current());
        damage(&f.dest).unwrap();
        assert_eq!(
            fs::metadata(&f.src).unwrap().len(),
            fs::metadata(&f.dest).unwrap().len()
        );
        assert!(!f.current());
        assert!(!f.stamp.exists());
        f.publish().unwrap();
        fs::File::options()
            .write(true)
            .open(&f.dest)
            .unwrap()
            .set_len(8192)
            .unwrap();
        assert!(!f.current());
        f.publish().unwrap();
        fs::remove_file(&f.dest).unwrap();
        assert!(!f.current());
    }

    #[test]
    fn legacy_stamp_is_upgraded_only_for_a_valid_stream() {
        let f = Fixture::new();
        f.publish().unwrap();
        let receipt = fs::read(&f.stamp).unwrap();
        fs::write(&f.stamp, KEY).unwrap();
        assert!(f.current());
        assert_eq!(fs::read(&f.stamp).unwrap(), receipt);
        fs::write(&f.stamp, KEY).unwrap();
        damage(&f.dest).unwrap();
        assert!(!f.current());
        assert!(!f.stamp.exists());
    }

    #[test]
    fn retry_the_same_export_once_for_either_readback() {
        for final_file in [false, true] {
            let f = Fixture::new();
            let mut reads = 0;
            publish_checked(&f.src, &f.dest, &f.stamp, KEY, |path, expected| {
                assert!(!f.stamp.exists());
                if (path == f.dest) == final_file {
                    reads += 1;
                    if reads == 1 {
                        damage(path)?;
                    }
                }
                matches(path, expected)
            })
            .unwrap();
            assert_eq!(reads, 2);
            assert!(f.current());
            assert_eq!(fs::read(&f.src).unwrap(), fs::read(&f.dest).unwrap());
        }
    }

    #[test]
    fn failed_staging_preserves_previous_copy_and_io_errors_do_not_retry() {
        let f = Fixture::new();
        f.publish().unwrap();
        let saved = fs::read(&f.stamp).unwrap();
        for timeout in [true, false] {
            let mut tries = 0;
            let result = publish_checked(&f.src, &f.dest, &f.stamp, KEY, |path, expected| {
                assert_ne!(path, f.dest);
                tries += 1;
                if timeout {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                damage(path)?;
                matches(path, expected)
            });
            assert!(result.is_err());
            assert_eq!(tries, if timeout { 1 } else { 2 });
            assert_eq!(fs::read(&f.stamp).unwrap(), saved);
            assert!(f.current());
            assert_eq!(fs::read_dir(f.dest.parent().unwrap()).unwrap().count(), 1);
        }
    }

    #[test]
    fn failed_final_readback_revokes_even_a_forced_replacement_stamp() {
        let f = Fixture::new();
        f.publish().unwrap();
        let result = publish_checked(&f.src, &f.dest, &f.stamp, KEY, |path, expected| {
            if path == f.dest {
                damage(path)?;
            }
            matches(path, expected)
        });
        assert!(result.is_err());
        assert!(!f.stamp.exists());
        f.publish().unwrap();
        assert!(f.current());
    }

    #[test]
    fn bad_local_trailer_cannot_become_a_trusted_digest() {
        let f = Fixture::new();
        let mut bytes = fs::read(&f.src).unwrap();
        bytes.pop();
        fs::write(&f.src, bytes).unwrap();
        assert!(f.publish().is_err());
        assert!(!f.dest.exists() && !f.stamp.exists());
    }
}
