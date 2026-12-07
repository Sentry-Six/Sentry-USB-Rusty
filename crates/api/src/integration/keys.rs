//! Access keys for Home Assistant: one per sign-in, read-only, and good
//! only for `/api/integration/*`. The Pi keeps a SHA-256 hash of each key
//! with a name, when it was created and when it was last used; the key
//! itself is shown once, in the answer to the sign-in.
//!
//! The file sits on `/mutable` because the system drive is read-only while
//! the Pi runs: a file beside sentryusb.conf would not survive a restart,
//! and Home Assistant would have to sign in again after every reboot.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use ring::digest::{SHA256, digest};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use tracing::{info, warn};

/// Every key starts with this, so one found in a log or a paste is
/// recognisable.
pub const KEY_PREFIX: &str = "susb_";
const KEY_BYTES: usize = 32;
/// A sign-in past this many replaces the connection used longest ago.
pub const MAX_KEYS: usize = 10;
pub const MAX_NAME_CHARS: usize = 40;
pub const DEFAULT_NAME: &str = "Home Assistant";
const FILE_NAME: &str = ".sentryusb-integration-keys.json";
/// "Last used" reaches the disk at most this often; Home Assistant asks for
/// the status every few seconds and the card doesn't need better.
const LAST_USED_SAVE_SECS: i64 = 60 * 60;

/// One Home Assistant connection as the Settings page lists it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Connection {
    pub id: String,
    pub name: String,
    /// Unix time.
    pub created: i64,
    pub last_used: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct StoredKey {
    id: String,
    name: String,
    /// SHA-256 of the key, in hex.
    hash: String,
    created: i64,
    #[serde(default)]
    last_used: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Stored {
    /// Random, so `login` can't be compared between Pis.
    #[serde(default)]
    salt: String,
    /// A salted hash of the web login the keys were issued under.
    #[serde(default)]
    login: String,
    #[serde(default)]
    keys: Vec<StoredKey>,
}

#[derive(Debug, Default)]
struct State {
    /// False until the file's folder has been there to read from.
    loaded: bool,
    stored: Stored,
    /// When `stored` last reached the disk.
    saved_at: i64,
}

/// Whether a presented key opens the integration.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Valid,
    Invalid,
    /// The keys can't be read yet (the folder they live in isn't mounted).
    Unavailable,
}

#[derive(Debug)]
pub struct KeyStore {
    /// Empty keeps everything in memory.
    path: PathBuf,
    /// The web login right now: `username\0password`, or none without one.
    login: Option<String>,
    /// For a folder that is a mount point: whether the drive is mounted.
    mounted: Option<fn(&Path) -> bool>,
    state: Mutex<State>,
}

fn random_hex(bytes: usize) -> Option<String> {
    let mut buffer = vec![0u8; bytes];
    SystemRandom::new().fill(&mut buffer).ok()?;
    Some(hex::encode(buffer))
}

fn hash_hex(text: &str) -> String {
    hex::encode(digest(&SHA256, text.as_bytes()))
}

fn login_tag(salt: &str, login: &str) -> String {
    hash_hex(&format!("sentryusb-integration-login:v1\0{salt}\0{login}"))
}

/// Compares without stopping at the first difference.
fn same_bytes(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |diff, (x, y)| diff | (x ^ y)) == 0
}

/// A name as it is stored and shown: one line, printable, at most
/// `MAX_NAME_CHARS` characters; "Home Assistant" when nothing is left.
pub fn clean_name(raw: Option<&str>) -> String {
    let words: Vec<String> = raw
        .unwrap_or_default()
        .split_whitespace()
        .map(|word| word.chars().filter(|c| !c.is_control() && !matches!(c, '<' | '>')).collect::<String>())
        .filter(|word| !word.is_empty())
        .collect();
    let name: String = words.join(" ").chars().take(MAX_NAME_CHARS).collect();
    let name = name.trim_end().to_string();
    if name.is_empty() { DEFAULT_NAME.to_string() } else { name }
}

/// Writes `data` so that only root can ever read it, replacing `path` in
/// one step.
fn write_private(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let tmp = path.with_extension("json.tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&tmp)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // A leftover temporary file keeps the mode it was made with.
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    file.write_all(data)?;
    file.sync_all()?;
    std::fs::rename(&tmp, path)
}

impl KeyStore {
    /// Keys in memory only.
    pub fn in_memory(login: Option<(&str, &str)>) -> Self {
        Self::at(PathBuf::new(), login, None)
    }

    /// Keys kept in `folder`. `login` is the web login in force, if any.
    pub fn in_folder(folder: &Path, login: Option<(&str, &str)>) -> Self {
        Self::at(folder.join(FILE_NAME), login, None)
    }

    /// Keys kept in `folder`, which is a drive's mount point: the folder is
    /// there, empty, while the drive is not mounted, so a missing file only
    /// means "no keys" once `mounted` says the drive is. Until then the keys
    /// are not known, and a valid key is told to try again, not refused.
    pub fn in_mounted_folder(folder: &Path, login: Option<(&str, &str)>, mounted: fn(&Path) -> bool) -> Self {
        Self::at(folder.join(FILE_NAME), login, Some(mounted))
    }

    fn at(path: PathBuf, login: Option<(&str, &str)>, mounted: Option<fn(&Path) -> bool>) -> Self {
        let store = Self {
            path,
            login: login.map(|(username, password)| format!("{username}\0{password}")),
            mounted,
            state: Mutex::new(State::default()),
        };
        // Reads the file now if it can, so a changed login signs Home
        // Assistant out at start rather than at its next request.
        drop(store.ready());
        store
    }

    /// The state, read from the disk first if that hasn't worked yet.
    fn ready(&self) -> std::sync::MutexGuard<'_, State> {
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if !state.loaded {
            self.load(&mut state);
        }
        state
    }

    fn load(&self, state: &mut State) {
        if self.path.as_os_str().is_empty() {
            state.loaded = true;
            return;
        }
        match std::fs::read_to_string(&self.path) {
            Ok(text) => {
                state.stored = serde_json::from_str(&text).unwrap_or_else(|error| {
                    warn!("[integration] the saved Home Assistant connections can't be read ({error}); starting with none");
                    Stored::default()
                });
                state.loaded = true;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                // No file yet is "no keys" only when its folder is there
                // and, for a mount point, the drive is mounted on it;
                // otherwise the drive it lives on isn't mounted yet.
                state.loaded = self.path.parent().is_some_and(|folder| {
                    folder.is_dir() && self.mounted.is_none_or(|mounted| mounted(folder))
                });
            }
            Err(error) => {
                warn!("[integration] the saved Home Assistant connections can't be read: {error}");
            }
        }
        if state.loaded {
            self.drop_keys_of_another_login(state);
        }
    }

    /// A key stands for the web login it was issued under. With that login
    /// changed or switched off, every key goes.
    fn drop_keys_of_another_login(&self, state: &mut State) {
        if state.stored.keys.is_empty() {
            return;
        }
        let same = self
            .login
            .as_deref()
            .is_some_and(|login| same_bytes(login_tag(&state.stored.salt, login).as_bytes(), state.stored.login.as_bytes()));
        if !same {
            info!(
                "[integration] the web login changed: signed out {} Home Assistant connection(s)",
                state.stored.keys.len()
            );
            state.stored.keys.clear();
            self.save(state, 0);
        }
    }

    fn save(&self, state: &mut State, now: i64) {
        if self.path.as_os_str().is_empty() {
            return;
        }
        let written = serde_json::to_vec(&state.stored)
            .map_err(std::io::Error::other)
            .and_then(|data| write_private(&self.path, &data));
        match written {
            Ok(()) => state.saved_at = now,
            Err(error) => warn!("[integration] could not save the Home Assistant connections: {error}"),
        }
    }

    /// Makes a key named `name` and returns it. This is the only time the
    /// key exists outside Home Assistant. `None` when the keys can't be
    /// stored right now.
    pub fn create(&self, name: &str, now: i64) -> Option<String> {
        let login = self.login.as_deref()?;
        let mut state = self.ready();
        if !state.loaded {
            return None;
        }
        let key = format!("{KEY_PREFIX}{}", random_hex(KEY_BYTES)?);
        let id = random_hex(6)?;
        if state.stored.keys.is_empty() || state.stored.salt.is_empty() {
            state.stored.salt = random_hex(16)?;
            state.stored.keys.clear();
        }
        state.stored.login = login_tag(&state.stored.salt, login);
        while state.stored.keys.len() >= MAX_KEYS {
            let oldest = state
                .stored
                .keys
                .iter()
                .enumerate()
                .min_by_key(|(_, key)| key.last_used.unwrap_or(key.created))
                .map(|(index, _)| index)
                .unwrap_or(0);
            let dropped = state.stored.keys.remove(oldest);
            info!("[integration] replaced the Home Assistant connection used longest ago ({:?})", dropped.name);
        }
        state.stored.keys.push(StoredKey {
            id,
            name: clean_name(Some(name)),
            hash: hash_hex(&key),
            created: now,
            last_used: None,
        });
        self.save(&mut state, now);
        Some(key)
    }

    /// Checks a presented key against every stored hash and notes the use.
    pub fn verify(&self, presented: &str, now: i64) -> Verdict {
        let mut state = self.ready();
        if !state.loaded {
            return Verdict::Unavailable;
        }
        let hash = hash_hex(presented);
        let mut found = None;
        for (index, key) in state.stored.keys.iter().enumerate() {
            if same_bytes(hash.as_bytes(), key.hash.as_bytes()) {
                found = Some(index);
            }
        }
        let Some(index) = found.filter(|_| presented.starts_with(KEY_PREFIX)) else {
            return Verdict::Invalid;
        };
        let first_use = state.stored.keys[index].last_used.is_none();
        state.stored.keys[index].last_used = Some(now);
        if first_use || now - state.saved_at >= LAST_USED_SAVE_SECS {
            self.save(&mut state, now);
        }
        Verdict::Valid
    }

    /// The connections, oldest first.
    pub fn list(&self) -> Vec<Connection> {
        let state = self.ready();
        let mut connections: Vec<Connection> = state
            .stored
            .keys
            .iter()
            .map(|key| Connection {
                id: key.id.clone(),
                name: key.name.clone(),
                created: key.created,
                last_used: key.last_used,
            })
            .collect();
        connections.sort_by_key(|connection| connection.created);
        connections
    }

    /// Removes the connection that holds `presented`, the key itself. For a
    /// Home Assistant that signs in again: its new key takes the old one's
    /// place instead of being listed beside it. False when no connection
    /// holds that key.
    pub fn revoke_key(&self, presented: &str, now: i64) -> bool {
        let mut state = self.ready();
        if !state.loaded || !presented.starts_with(KEY_PREFIX) {
            return false;
        }
        let hash = hash_hex(presented);
        let before = state.stored.keys.len();
        state.stored.keys.retain(|key| !same_bytes(hash.as_bytes(), key.hash.as_bytes()));
        if state.stored.keys.len() == before {
            return false;
        }
        self.save(&mut state, now);
        true
    }

    /// Removes one connection. False when there is none with that id.
    pub fn revoke(&self, id: &str, now: i64) -> bool {
        let mut state = self.ready();
        let before = state.stored.keys.len();
        state.stored.keys.retain(|key| key.id != id);
        if state.stored.keys.len() == before {
            return false;
        }
        self.save(&mut state, now);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOGIN: Option<(&str, &str)> = Some(("admin", "secret"));

    #[test]
    fn a_key_is_random_prefixed_and_url_safe() {
        let store = KeyStore::in_memory(LOGIN);
        let first = store.create("Home Assistant", 100).unwrap();
        let second = store.create("Home Assistant", 100).unwrap();
        assert_ne!(first, second);
        for key in [&first, &second] {
            let random = key.strip_prefix(KEY_PREFIX).expect("the prefix");
            // 32 random bytes as hex.
            assert_eq!(random.len(), 64);
            assert!(key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'));
        }
    }

    #[test]
    fn only_the_hash_is_stored() {
        let folder = tempfile::tempdir().unwrap();
        let store = KeyStore::in_folder(folder.path(), LOGIN);
        let key = store.create("Kitchen", 100).unwrap();
        let saved = std::fs::read_to_string(folder.path().join(FILE_NAME)).unwrap();
        assert!(!saved.contains(&key));
        assert!(!saved.contains(key.strip_prefix(KEY_PREFIX).unwrap()));
        assert!(!saved.contains("secret"), "the web password must not be in the file");
        assert!(saved.contains(&hash_hex(&key)));
        assert!(saved.contains("Kitchen"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(folder.path().join(FILE_NAME)).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn a_key_verifies_until_it_is_revoked() {
        let store = KeyStore::in_memory(LOGIN);
        let key = store.create("Home Assistant", 100).unwrap();
        assert_eq!(store.verify(&key, 200), Verdict::Valid);
        for wrong in ["", "susb_", &key[..key.len() - 1], &format!("{key}0"), &key.to_uppercase(), &hash_hex(&key)] {
            assert_eq!(store.verify(wrong, 200), Verdict::Invalid, "{wrong:?}");
        }
        let listed = store.list();
        assert_eq!(listed.len(), 1);
        assert_eq!((listed[0].name.as_str(), listed[0].created, listed[0].last_used), ("Home Assistant", 100, Some(200)));
        assert!(!store.revoke("no-such-id", 300));
        assert!(store.revoke(&listed[0].id, 300));
        assert_eq!(store.verify(&key, 400), Verdict::Invalid);
        assert!(store.list().is_empty());
    }

    #[test]
    fn signing_in_again_can_replace_the_key_it_held() {
        let store = KeyStore::in_memory(Some(("scott", "pw")));
        let old = store.create("Home Assistant", 100).unwrap();
        let other = store.create("Home Assistant", 110).unwrap();
        let new = store.create("Home Assistant", 200).unwrap();
        assert!(store.revoke_key(&old, 200));
        assert_eq!(store.verify(&old, 201), Verdict::Invalid);
        assert_eq!(store.verify(&other, 201), Verdict::Valid);
        assert_eq!(store.verify(&new, 201), Verdict::Valid);
        assert_eq!(store.list().len(), 2);
        // A key nobody holds, or text that is not a key, removes nothing.
        assert!(!store.revoke_key(&old, 202));
        assert!(!store.revoke_key("not-a-key", 202));
        assert_eq!(store.list().len(), 2);
    }

    #[test]
    fn keys_survive_a_restart_with_the_same_login() {
        let folder = tempfile::tempdir().unwrap();
        let key = KeyStore::in_folder(folder.path(), LOGIN).create("Home Assistant", 100).unwrap();
        let restarted = KeyStore::in_folder(folder.path(), LOGIN);
        assert_eq!(restarted.verify(&key, 200), Verdict::Valid);
    }

    #[test]
    fn a_changed_or_removed_login_signs_every_connection_out() {
        for changed in [Some(("admin", "another")), Some(("someone", "secret")), None] {
            let folder = tempfile::tempdir().unwrap();
            let before = KeyStore::in_folder(folder.path(), LOGIN);
            let key = before.create("Home Assistant", 100).unwrap();
            before.create("Second", 100).unwrap();

            let after = KeyStore::in_folder(folder.path(), changed);
            assert_eq!(after.verify(&key, 200), Verdict::Invalid, "{changed:?}");
            assert!(after.list().is_empty());
            // And it stays that way when the old login comes back.
            let back = KeyStore::in_folder(folder.path(), LOGIN);
            assert_eq!(back.verify(&key, 300), Verdict::Invalid);
        }
    }

    #[test]
    fn no_key_is_made_without_a_web_login() {
        assert_eq!(KeyStore::in_memory(None).create("Home Assistant", 100), None);
    }

    #[test]
    fn past_the_cap_the_connection_used_longest_ago_is_replaced() {
        let store = KeyStore::in_memory(LOGIN);
        let keys: Vec<String> = (0..MAX_KEYS).map(|i| store.create(&format!("HA {i}"), 100 + i as i64).unwrap()).collect();
        // Every one but the second has been used since.
        for (index, key) in keys.iter().enumerate() {
            if index != 1 {
                assert_eq!(store.verify(key, 1_000), Verdict::Valid);
            }
        }
        let newest = store.create("One more", 2_000).unwrap();
        assert_eq!(store.list().len(), MAX_KEYS);
        assert_eq!(store.verify(&keys[1], 2_100), Verdict::Invalid);
        assert_eq!(store.verify(&keys[0], 2_100), Verdict::Valid);
        assert_eq!(store.verify(&newest, 2_100), Verdict::Valid);
    }

    #[test]
    fn last_used_is_written_at_most_once_an_hour() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join(FILE_NAME);
        let store = KeyStore::in_folder(folder.path(), LOGIN);
        let key = store.create("Home Assistant", 100).unwrap();
        let saved_last_used = || {
            let stored: Stored = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
            stored.keys[0].last_used
        };
        store.verify(&key, 200);
        assert_eq!(saved_last_used(), Some(200), "the first use is saved");
        store.verify(&key, 230);
        assert_eq!(saved_last_used(), Some(200));
        assert_eq!(store.list()[0].last_used, Some(230), "the card still sees the newest use");
        store.verify(&key, 200 + LAST_USED_SAVE_SECS);
        assert_eq!(saved_last_used(), Some(200 + LAST_USED_SAVE_SECS));
    }

    #[test]
    fn keys_wait_for_their_folder_instead_of_starting_empty() {
        let parent = tempfile::tempdir().unwrap();
        let folder = parent.path().join("mutable");
        std::fs::create_dir(&folder).unwrap();
        let key = KeyStore::in_folder(&folder, LOGIN).create("Home Assistant", 100).unwrap();

        // The drive isn't mounted yet when the daemon starts.
        let hidden = parent.path().join("unmounted");
        std::fs::rename(&folder, &hidden).unwrap();
        let store = KeyStore::in_folder(&folder, LOGIN);
        assert_eq!(store.verify(&key, 200), Verdict::Unavailable);
        assert_eq!(store.create("Another", 200), None);

        std::fs::rename(&hidden, &folder).unwrap();
        assert_eq!(store.verify(&key, 300), Verdict::Valid);
    }

    #[test]
    fn an_empty_mount_point_is_not_mistaken_for_no_keys() {
        use std::sync::atomic::{AtomicBool, Ordering};
        static MOUNTED: AtomicBool = AtomicBool::new(false);
        fn mounted(_: &Path) -> bool { MOUNTED.load(Ordering::SeqCst) }

        // The drive's own folder, holding a key from an earlier run.
        let drive = tempfile::tempdir().unwrap();
        let key = KeyStore::in_folder(drive.path(), LOGIN).create("Home Assistant", 100).unwrap();
        let keys_file = std::fs::read(drive.path().join(FILE_NAME)).unwrap();

        // The daemon starts before the drive is mounted: the mount point is
        // there and empty. The key is not refused, and no sign-in is taken.
        let mount_point = tempfile::tempdir().unwrap();
        let store = KeyStore::in_mounted_folder(mount_point.path(), LOGIN, mounted);
        assert_eq!(store.verify(&key, 200), Verdict::Unavailable);
        assert_eq!(store.create("Another", 200), None);
        assert!(!mount_point.path().join(FILE_NAME).exists(), "nothing is written under the mount point");

        // The drive arrives with its keys.
        std::fs::write(mount_point.path().join(FILE_NAME), &keys_file).unwrap();
        MOUNTED.store(true, Ordering::SeqCst);
        assert_eq!(store.verify(&key, 300), Verdict::Valid);

        // Mounted and really without a keys file: no keys, and a sign-in works.
        let fresh = tempfile::tempdir().unwrap();
        let store = KeyStore::in_mounted_folder(fresh.path(), LOGIN, mounted);
        assert_eq!(store.verify(&key, 400), Verdict::Invalid);
        assert!(store.create("Home Assistant", 400).is_some());
    }

    #[test]
    fn names_are_one_short_printable_line() {
        assert_eq!(clean_name(None), "Home Assistant");
        assert_eq!(clean_name(Some("  \n\t ")), "Home Assistant");
        assert_eq!(clean_name(Some("  Home\tAssistant \n (kitchen) ")), "Home Assistant (kitchen)");
        assert_eq!(clean_name(Some("<b>HA</b>\u{0007}\u{001b}[31m")), "bHA/b[31m");
        let long = clean_name(Some(&"x".repeat(500)));
        assert_eq!(long.chars().count(), MAX_NAME_CHARS);
        assert_eq!(clean_name(Some(&format!("{} y", "é".repeat(MAX_NAME_CHARS - 1)))).chars().count(), MAX_NAME_CHARS - 1);
    }
}
