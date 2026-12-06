//! Short writes to the read-only root and boot partitions.
//!
//! `/root/bin/remountfs_rw` makes both writable and leaves them that way
//! until the next reboot, so every settings save used to leave the Pi
//! open to SD corruption on the next power cut. [`WritableRoot`] makes them
//! writable while a guard is held and then puts back whichever was
//! read-only before.
//!
//! Every process that writes at runtime (this daemon, `sentryusb-ble-action`
//! and the Python BLE daemon) takes the same two `flock`s under `/run`:
//! `.lock` serializes the bookkeeping, and each holder keeps a shared lock
//! on `.holders` for as long as it writes. The last holder to leave, in any
//! process, is the one whose exclusive try-lock on `.holders` succeeds, and
//! only it restores read-only. What was read-only is recorded in `.state`
//! by the first holder, so a holder that dies mid-write (its locks go with
//! it) still gets read-only restored by the next one to finish.

use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Boot partition mount points, in the order `remountfs_rw` checks them.
const BOOT_CANDIDATES: [&str; 4] = ["/sentryusb", "/teslausb", "/boot/firmware", "/boot"];

/// What the first holder found read-only, so the last one restores exactly that.
#[derive(Debug, Default, PartialEq)]
struct Restore {
    root: bool,
    boot: Option<PathBuf>,
}

impl Restore {
    fn encode(&self) -> String {
        let boot = self.boot.as_deref().map(|p| p.display().to_string()).unwrap_or_default();
        format!("root={}\nboot={}\n", if self.root { "ro" } else { "rw" }, boot)
    }

    fn decode(text: &str) -> Restore {
        let mut r = Restore::default();
        for line in text.lines() {
            match line.split_once('=') {
                Some(("root", v)) => r.root = v == "ro",
                Some(("boot", v)) if !v.is_empty() => r.boot = Some(PathBuf::from(v)),
                _ => {}
            }
        }
        r
    }
}

trait Mounts: Send + Sync {
    /// /proc/mounts text.
    fn mounts(&self) -> String;
    fn remount(&self, mount_point: &Path, read_only: bool) -> bool;
    fn canonicalize(&self, path: &Path) -> Option<PathBuf>;
}

struct System;

impl Mounts for System {
    fn mounts(&self) -> String {
        std::fs::read_to_string("/proc/self/mounts").unwrap_or_default()
    }

    fn remount(&self, mount_point: &Path, read_only: bool) -> bool {
        if read_only {
            // Flush just this filesystem; a plain sync would also wait on a
            // stalled CIFS/NFS archive mount.
            let _ = std::process::Command::new("sync").arg("-f").arg(mount_point).status();
        }
        std::process::Command::new("mount")
            .arg("-o")
            .arg(if read_only { "remount,ro" } else { "remount,rw" })
            .arg(mount_point)
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }

    fn canonicalize(&self, path: &Path) -> Option<PathBuf> {
        std::fs::canonicalize(path).ok()
    }
}

/// Options of the last mount at `mount_point` in /proc/mounts text.
fn mount_options<'a>(mounts: &'a str, mount_point: &Path) -> Option<&'a str> {
    let target = mount_point.to_str()?;
    mounts.lines().rev().find_map(|l| {
        let mut f = l.split_whitespace();
        let (_dev, at, _fs, opts) = (f.next()?, f.next()?, f.next()?, f.next()?);
        (at == target).then_some(opts)
    })
}

fn read_only(mounts: &str, mount_point: &Path) -> bool {
    mount_options(mounts, mount_point).is_some_and(|o| o.split(',').any(|o| o == "ro"))
}

/// The boot partition's own mount point, if it is a separate mount.
fn boot_mount(m: &dyn Mounts, mounts: &str) -> Option<PathBuf> {
    BOOT_CANDIDATES
        .iter()
        .filter_map(|c| m.canonicalize(Path::new(c)))
        .find(|p| p != Path::new("/") && mount_options(mounts, p).is_some())
}

/// What is read-only now, for the first holder to record.
fn capture(m: &dyn Mounts) -> Restore {
    let mounts = m.mounts();
    Restore {
        root: read_only(&mounts, Path::new("/")),
        boot: boot_mount(m, &mounts).filter(|b| read_only(&mounts, b)),
    }
}

/// Makes writable whatever is read-only now, recorded or not: someone may
/// have remounted read-only since the record was made.
fn make_writable(m: &dyn Mounts) {
    let mounts = m.mounts();
    for p in std::iter::once(PathBuf::from("/")).chain(boot_mount(m, &mounts)) {
        if read_only(&mounts, &p) && !m.remount(&p, false) {
            tracing::warn!("could not make {} writable", p.display());
        }
    }
}

/// Last holder: put back what was read-only. Returns what could not be
/// restored, so the record can stay for the next holder to retry.
fn finish(m: &dyn Mounts, restore: &Restore) -> Restore {
    let mut left = Restore::default();
    // Boot first: it may be mounted under /.
    if let Some(boot) = &restore.boot {
        if !m.remount(boot, true) {
            left.boot = Some(boot.clone());
        }
    }
    if restore.root && !m.remount(Path::new("/"), true) {
        left.root = true;
    }
    if left != Restore::default() {
        // Busy (a file still open for writing): stays writable until the
        // next holder finishes or the reboot.
        tracing::warn!("could not make everything read-only again; will retry");
    }
    left
}

/// Writes the record so a crash between here and the remount still leaves it.
fn write_state(path: &Path, restore: &Restore) -> bool {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, restore.encode()).is_ok() && std::fs::rename(&tmp, path).is_ok()
}

#[derive(Clone)]
struct Paths {
    lock: PathBuf,
    holders: PathBuf,
    state: PathBuf,
}

impl Paths {
    fn run() -> Paths {
        Paths {
            lock: "/run/sentryusb-rootfs.lock".into(),
            holders: "/run/sentryusb-rootfs.holders".into(),
            state: "/run/sentryusb-rootfs.state".into(),
        }
    }
}

/// An off-Pi development run (see [`crate::find_config_path`]), where /run
/// may not be writable and there is nothing to protect.
fn development_host() -> bool {
    std::env::var_os("SENTRYUSB_CONFIG_PATH").is_some_and(|v| !v.is_empty())
}

fn open(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().read(true).write(true).create(true).truncate(false).open(path)
}

/// Keeps the root and boot partitions writable while held.
#[must_use = "the partitions go back to read-only when the guard is dropped"]
pub struct WritableRoot {
    holder: Option<File>,
    paths: Paths,
    mounts: Arc<dyn Mounts>,
}

impl WritableRoot {
    pub fn acquire() -> Self {
        Self::acquire_with(Arc::new(System), Paths::run())
    }

    /// False when the guard failed closed (no lock files or no record), so a
    /// caller that would otherwise unlock on its own must not.
    pub fn is_held(&self) -> bool {
        self.holder.is_some()
    }

    fn hold_with(mounts: Arc<dyn Mounts>, paths: Paths, unlock: bool) -> Self {
        let (Ok(lock), Ok(holder)) = (open(&paths.lock), open(&paths.holders)) else {
            if unlock && development_host() {
                let _ = mounts.remount(Path::new("/"), false);
            } else {
                // Fail closed: unlocking without a way to relock is the bug
                // this guard exists to fix. The write fails instead.
                tracing::warn!("rootfs lock files unavailable; leaving the filesystem as it is");
            }
            return WritableRoot { holder: None, paths, mounts };
        };
        if lock.lock().is_err() {
            tracing::warn!("could not take the rootfs lock; leaving the filesystem as it is");
            return WritableRoot { holder: None, paths, mounts };
        }
        // Registered as a holder before anything is unlocked, so a failure
        // here leaves nothing writable.
        let recorded = paths.state.exists() || write_state(&paths.state, &capture(mounts.as_ref()));
        if !recorded || holder.lock_shared().is_err() {
            // Without a record or a lease nobody could restore safely.
            tracing::warn!("could not register as a rootfs writer; leaving the filesystem as it is");
            let _ = lock.unlock();
            return WritableRoot { holder: None, paths, mounts };
        }
        if unlock {
            make_writable(mounts.as_ref());
        }
        let _ = lock.unlock();
        WritableRoot { holder: Some(holder), paths, mounts }
    }

    /// Like [`WritableRoot::acquire`] but makes nothing writable: it records
    /// what is read-only now and, when the last holder leaves, restores that.
    /// For the startup migration, whose script unlocks root itself only once
    /// its download is in hand; offline, nothing was unlocked and nothing
    /// changes.
    pub fn hold_without_unlocking() -> Self {
        Self::hold_with(Arc::new(System), Paths::run(), false)
    }

    fn acquire_with(mounts: Arc<dyn Mounts>, paths: Paths) -> Self {
        Self::hold_with(mounts, paths, true)
    }
}

impl Drop for WritableRoot {
    fn drop(&mut self) {
        let Some(holder) = self.holder.take() else { return };
        // Without the bookkeeping lock, just leave: the record stays and a
        // later holder restores read-only.
        let Ok(lock) = open(&self.paths.lock) else { return };
        if lock.lock().is_err() {
            return;
        }
        drop(holder);
        // Any other holder, in any process, still has its shared lock.
        if let Ok(probe) = open(&self.paths.holders) {
            if probe.try_lock().is_ok() {
                if let Ok(text) = std::fs::read_to_string(&self.paths.state) {
                    // Partly restored: keep the whole record, so whoever
                    // unlocks next relocks everything it covers.
                    if finish(self.mounts.as_ref(), &Restore::decode(&text)) == Restore::default() {
                        let _ = std::fs::remove_file(&self.paths.state);
                    }
                }
                let _ = probe.unlock();
            }
        }
        let _ = lock.unlock();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::sync::Mutex;

    /// Mount points and whether each is read-only; logs every remount.
    struct Fake {
        ro: Mutex<BTreeMap<String, bool>>,
        log: Mutex<Vec<String>>,
        /// Mount points whose read-only remount fails.
        busy: Mutex<Vec<String>>,
        links: Vec<(&'static str, &'static str)>,
    }

    impl Fake {
        fn new(mounts: &[(&str, bool)]) -> Arc<Fake> {
            Arc::new(Fake {
                ro: Mutex::new(mounts.iter().map(|(p, ro)| (p.to_string(), *ro)).collect()),
                log: Mutex::new(Vec::new()),
                busy: Mutex::new(Vec::new()),
                links: vec![("/sentryusb", "/boot/firmware"), ("/boot/firmware", "/boot/firmware"), ("/boot", "/boot")],
            })
        }
        fn log(&self) -> Vec<String> {
            self.log.lock().unwrap().clone()
        }
        fn is_ro(&self, p: &str) -> bool {
            self.ro.lock().unwrap()[p]
        }
    }

    impl Mounts for Fake {
        fn mounts(&self) -> String {
            self.ro.lock().unwrap().iter()
                .map(|(p, ro)| format!("/dev/x {p} ext4 {},noatime 0 0\n", if *ro { "ro" } else { "rw" }))
                .collect()
        }
        fn remount(&self, p: &Path, ro: bool) -> bool {
            let p = p.display().to_string();
            if ro && self.busy.lock().unwrap().contains(&p) {
                return false;
            }
            self.ro.lock().unwrap().insert(p.clone(), ro);
            self.log.lock().unwrap().push(format!("{} {p}", if ro { "ro" } else { "rw" }));
            true
        }
        fn canonicalize(&self, p: &Path) -> Option<PathBuf> {
            self.links.iter().find(|(l, _)| Path::new(l) == p).map(|(_, t)| PathBuf::from(t))
        }
    }

    /// Each test removes its own directory when its thread ends.
    /// A spawned process briefly inherits every open descriptor, so another
    /// test's holder lock could look held; these tests take turns.
    static SERIAL: Mutex<()> = Mutex::new(());

    struct TempDir(PathBuf, #[allow(dead_code)] std::sync::MutexGuard<'static, ()>);
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    thread_local! {
        static TEMP: std::cell::RefCell<Vec<TempDir>> = const { std::cell::RefCell::new(Vec::new()) };
    }

    fn temp_paths() -> Paths {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("sentryusb-rootfs-{}-{n}", std::process::id()));
        let serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        TEMP.with(|t| t.borrow_mut().push(TempDir(dir.clone(), serial)));
        Paths { lock: dir.join("lock"), holders: dir.join("holders"), state: dir.join("state") }
    }

    fn guard(m: &Arc<Fake>, paths: &Paths) -> WritableRoot {
        WritableRoot::acquire_with(m.clone(), paths.clone())
    }

    const READ_ONLY: &[(&str, bool)] = &[("/", true), ("/boot/firmware", true)];

    #[test]
    fn read_only_partitions_go_back_to_read_only() {
        let (m, paths) = (Fake::new(READ_ONLY), temp_paths());
        let g = guard(&m, &paths);
        assert!(!m.is_ro("/") && !m.is_ro("/boot/firmware"));
        drop(g);
        assert_eq!(m.log(), ["rw /", "rw /boot/firmware", "ro /boot/firmware", "ro /"]);
        assert!(!paths.state.exists());
    }

    #[test]
    fn overlapping_holders_restore_once_after_the_last() {
        let (m, paths) = (Fake::new(READ_ONLY), temp_paths());
        let a = guard(&m, &paths);
        let b = guard(&m, &paths);
        drop(a);
        assert!(!m.is_ro("/"), "still held by the second holder");
        drop(b);
        assert_eq!(m.log(), ["rw /", "rw /boot/firmware", "ro /boot/firmware", "ro /"]);
    }

    #[test]
    fn a_hold_without_unlocking_restores_only_what_someone_else_unlocked() {
        let (m, paths) = (Fake::new(READ_ONLY), temp_paths());
        // Offline migration: the script never unlocks anything.
        drop(WritableRoot::hold_with(m.clone(), paths.clone(), false));
        assert!(m.is_ro("/") && m.is_ro("/boot/firmware"));
        // Online migration: the script unlocks root while the hold is held.
        let hold = WritableRoot::hold_with(m.clone(), paths.clone(), false);
        m.remount(Path::new("/"), false);
        drop(guard(&m, &paths)); // a save finishing meanwhile
        assert!(!m.is_ro("/"), "not while the migration holds it");
        drop(hold);
        assert!(m.is_ro("/"), "put back once the migration is done");
    }

    #[test]
    fn a_holder_in_another_process_blocks_the_restore() {
        let (m, paths) = (Fake::new(READ_ONLY), temp_paths());
        let g = guard(&m, &paths);
        // util-linux flock, as a second process holding its shared lock.
        let Ok(mut other) = std::process::Command::new("flock")
            .args(["-s", paths.holders.to_str().unwrap(), "sleep", "1"])
            .spawn()
        else {
            return; // no flock(1) on this host
        };
        std::thread::sleep(std::time::Duration::from_millis(300));
        drop(g);
        assert!(!m.is_ro("/"), "the other process is still writing");
        other.wait().unwrap();
        drop(guard(&m, &paths));
        assert!(m.is_ro("/") && m.is_ro("/boot/firmware"));
    }

    #[test]
    fn a_failed_restore_is_kept_for_the_next_holder() {
        let (m, paths) = (Fake::new(READ_ONLY), temp_paths());
        m.busy.lock().unwrap().push("/".into());
        drop(guard(&m, &paths));
        assert!(!m.is_ro("/") && m.is_ro("/boot/firmware"));
        assert_eq!(std::fs::read_to_string(&paths.state).unwrap(), "root=ro\nboot=/boot/firmware\n");
        m.busy.lock().unwrap().clear();
        drop(guard(&m, &paths));
        assert!(m.is_ro("/"), "retried by the next holder");
        assert!(!paths.state.exists());
    }

    #[test]
    fn a_partial_restore_keeps_the_whole_record() {
        let (m, paths) = (Fake::new(READ_ONLY), temp_paths());
        m.busy.lock().unwrap().push("/boot/firmware".into());
        drop(guard(&m, &paths));
        assert!(m.is_ro("/") && !m.is_ro("/boot/firmware"));
        m.busy.lock().unwrap().clear();
        // The next writer unlocks root again; its restore must cover root too.
        drop(guard(&m, &paths));
        assert!(m.is_ro("/") && m.is_ro("/boot/firmware"));
    }

    #[test]
    fn a_dead_holders_record_is_restored_by_the_next_one() {
        let (m, paths) = (Fake::new(&[("/", false), ("/boot/firmware", false)]), temp_paths());
        // A holder made things writable and died (its flock went with it).
        std::fs::write(&paths.state, "root=ro\nboot=/boot/firmware\n").unwrap();
        drop(guard(&m, &paths));
        assert_eq!(m.log(), ["ro /boot/firmware", "ro /"]);
    }

    #[test]
    fn already_writable_partitions_are_left_writable() {
        let (m, paths) = (Fake::new(&[("/", false), ("/boot/firmware", false)]), temp_paths());
        drop(guard(&m, &paths));
        assert!(m.log().is_empty());
    }

    #[test]
    fn only_what_was_read_only_is_restored() {
        let (m, paths) = (Fake::new(&[("/", false), ("/boot/firmware", true)]), temp_paths());
        drop(guard(&m, &paths));
        assert_eq!(m.log(), ["rw /boot/firmware", "ro /boot/firmware"]);
    }

    #[test]
    fn boot_on_the_root_filesystem_is_not_a_separate_mount() {
        let m = Arc::new(Fake {
            ro: Mutex::new([("/".to_string(), true)].into()),
            log: Mutex::new(Vec::new()),
            busy: Mutex::new(Vec::new()),
            links: vec![("/sentryusb", "/boot"), ("/boot", "/boot")],
        });
        assert_eq!(capture(m.as_ref()), Restore { root: true, boot: None });
    }

    #[test]
    fn without_a_record_nothing_is_unlocked() {
        let (m, mut paths) = (Fake::new(READ_ONLY), temp_paths());
        paths.state = paths.state.join("missing-dir/state");
        let g = guard(&m, &paths);
        assert!(!g.is_held());
        drop(g);
        assert!(m.log().is_empty(), "fails closed: the write itself will fail instead");
    }

    #[test]
    fn state_round_trips() {
        for r in [Restore::default(), Restore { root: true, boot: Some("/boot/firmware".into()) }] {
            assert_eq!(Restore::decode(&r.encode()), r);
        }
    }

    #[test]
    fn reads_mount_options() {
        let mounts = "/dev/mmcblk0p2 / ext4 ro,noatime 0 0\n\
                      /dev/mmcblk0p1 /boot/firmware vfat rw,noatime 0 0\n";
        assert!(read_only(mounts, Path::new("/")));
        assert!(!read_only(mounts, Path::new("/boot/firmware")));
        assert!(!read_only(mounts, Path::new("/mutable")));
        let later = format!("{mounts}/dev/mmcblk0p2 / ext4 rw,noatime 0 0\n");
        assert!(!read_only(&later, Path::new("/")));
    }
}
