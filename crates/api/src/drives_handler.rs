use std::collections::HashSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use serde::Deserialize;

use crate::router::AppState;
use sentryusb_drives::{DriveStore, aggregate_telemetry, grouper};

/// Shared with `awake_stop`.
const KEEP_AWAKE_WANTED_FLAG: &str = "/tmp/keep_awake_webui_wanted";

fn keep_awake_owners() -> &'static Mutex<HashSet<String>> {
    static OWNERS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    OWNERS.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Registers an idempotent keep-awake owner and writes the flag on 0→1.
pub fn register_keep_awake_want(owner: &str) {
    let mut set = keep_awake_owners().lock().unwrap();
    let was_empty = set.is_empty();
    set.insert(owner.to_string());
    if was_empty {
        let _ = std::fs::write(KEEP_AWAKE_WANTED_FLAG, b"");
    }
}

/// Releases an owner and removes the flag on 1→0.
pub fn release_keep_awake_want(owner: &str) {
    let mut set = keep_awake_owners().lock().unwrap();
    set.remove(owner);
    if set.is_empty() {
        let _ = std::fs::remove_file(KEEP_AWAKE_WANTED_FLAG);
    }
}

/// Clears stale in-memory and on-disk keep-awake state at startup.
pub fn clear_keep_awake_wanted() {
    keep_awake_owners().lock().unwrap().clear();
    let _ = std::fs::remove_file(KEEP_AWAKE_WANTED_FLAG);
}

#[derive(Clone)]
pub struct DriveState {
    pub store: Arc<DriveStore>,
    pub processor: Arc<sentryusb_drives::processor::Processor>,
    /// Blocks processing and reprocessing during JSON import.
    pub importing: Arc<AtomicBool>,
    /// The drive-data download build; one at a time (see `download_data`).
    pub export: Arc<ExportStatus>,
}

/// The drive-data download build: one at a time, served by `export_status` and
/// reported on the `drive_export` hub channel. Every change bumps `rev` and is
/// broadcast while the state lock is held, so status reads and events carry one
/// order that clients can compare across the WebSocket and HTTP.
pub struct ExportStatus {
    state: Mutex<ExportState>,
    /// Tells clients a restarted server's revisions start over.
    boot: u64,
    /// How long a download may make no progress before it is dropped.
    stall_limit: std::time::Duration,
    /// Woken when a build ends, for shutdown to wait on.
    build_ended: tokio::sync::Notify,
    #[cfg(test)]
    pause_at_first_progress: Mutex<Option<std::sync::mpsc::SyncSender<std::sync::mpsc::Sender<()>>>>,
}

#[derive(Default)]
struct ExportState {
    /// From a successful claim until the build has ended, so a request whose
    /// client went away holds the slot until its build has stopped.
    running: bool,
    /// Set once shutdown starts: no new builds.
    stopping: bool,
    /// Finished exports still being sent. Each keeps its file's space on disk
    /// (the name is already gone) until its download ends, fails or stalls.
    streaming: usize,
    /// Download sending tasks still running (they may be in a file read).
    senders: usize,
    routes: u64,
    total: u64,
    /// The route list is written; telemetry and the rest follow.
    routes_done: bool,
    /// The running build's cancel flag.
    cancel: Option<Arc<AtomicBool>>,
    /// The `attempt` id the running build's request carried.
    attempt: Option<String>,
    rev: u64,
    /// How the last build ended, for a page that missed its final event.
    last: Option<LastBuild>,
    /// Results of recent clicks, newest last: how each build with an attempt id
    /// ended, or `refused` for an id turned away while busy. Kept across builds
    /// so the page that clicked finds its own result after later ones.
    outcomes: std::collections::VecDeque<LastBuild>,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
struct LastBuild {
    phase: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    attempt: Option<String>,
}

/// Click results kept for status readers.
const OUTCOMES_KEPT: usize = 16;

/// A download that takes nothing for this long is dropped, freeing its file
/// and the export slot: a client that stopped reading cannot block exports.
const STALL_LIMIT: std::time::Duration = std::time::Duration::from_secs(120);

/// One download sending task; shutdown waits until it has ended.
struct SenderRunning(Arc<ExportStatus>);

impl Drop for SenderRunning {
    fn drop(&mut self) {
        {
            let mut state = self.0.state();
            state.senders = state.senders.saturating_sub(1);
        }
        self.0.build_ended.notify_waiters();
    }
}

/// One finished export being sent. New builds wait until it is dropped.
struct StreamPermit(Arc<ExportStatus>);

impl Drop for StreamPermit {
    fn drop(&mut self) {
        let mut state = self.0.state();
        state.streaming = state.streaming.saturating_sub(1);
    }
}

fn push_bounded<T>(list: &mut std::collections::VecDeque<T>, item: T) {
    if list.len() == OUTCOMES_KEPT {
        list.pop_front();
    }
    list.push_back(item);
}

impl Default for ExportStatus {
    fn default() -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        ExportStatus {
            state: Mutex::default(),
            // Kept below 2^53 so browsers read it exactly.
            boot: (nanos ^ u64::from(std::process::id())) & ((1 << 52) - 1),
            stall_limit: STALL_LIMIT,
            build_ended: tokio::sync::Notify::new(),
            #[cfg(test)]
            pause_at_first_progress: Mutex::default(),
        }
    }
}

/// Why a build could not be claimed.
enum ClaimRefused {
    Busy,
    Stopping,
    /// An update is being installed; builds write to the backing drive.
    Updating,
}

/// What a client sees of the build: the `export-status` body and, with a
/// `phase`, a `drive_export` event.
#[derive(serde::Serialize, Debug, PartialEq)]
struct ExportView {
    #[serde(skip_serializing_if = "Option::is_none")]
    phase: Option<&'static str>,
    boot: u64,
    rev: u64,
    running: bool,
    routes: u64,
    total: u64,
    #[serde(rename = "routesDone")]
    routes_done: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    attempt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    /// export-status only: how the last build ended.
    #[serde(rename = "lastPhase", skip_serializing_if = "Option::is_none")]
    last_phase: Option<&'static str>,
    #[serde(rename = "lastError", skip_serializing_if = "Option::is_none")]
    last_error: Option<String>,
    #[serde(rename = "lastAttempt", skip_serializing_if = "Option::is_none")]
    last_attempt: Option<String>,
    /// export-status only: results of recent clicks (see `ExportState::outcomes`).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    outcomes: Vec<LastBuild>,
}

impl ExportStatus {
    fn state(&self) -> std::sync::MutexGuard<'_, ExportState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn view(&self, state: &ExportState, phase: Option<&'static str>) -> ExportView {
        ExportView {
            phase,
            boot: self.boot,
            rev: state.rev,
            running: state.running,
            routes: state.routes,
            total: state.total,
            routes_done: state.routes_done,
            attempt: state.attempt.clone(),
            bytes: None,
            error: None,
            last_phase: None,
            last_error: None,
            last_attempt: None,
            outcomes: Vec::new(),
        }
    }

    fn publish(&self, hub: &sentryusb_ws::Hub, state: &mut ExportState, phase: &'static str, edit: impl FnOnce(&mut ExportView)) {
        state.rev += 1;
        let mut view = self.view(state, Some(phase));
        edit(&mut view);
        hub.broadcast("drive_export", &view);
    }

    /// Claims the build slot, announces the build and returns its cancel flag.
    /// A refusal is announced with the refused `attempt`, so the page that sent
    /// it can tell its own click was turned away.
    fn claim(&self, hub: &sentryusb_ws::Hub, attempt: Option<String>) -> Result<Arc<AtomicBool>, ClaimRefused> {
        let mut state = self.state();
        let refused = if state.stopping {
            Some(ClaimRefused::Stopping)
        } else if state.running || state.streaming > 0 || state.senders > 0 {
            Some(ClaimRefused::Busy)
        } else {
            None
        };
        if let Some(refused) = refused {
            // Only a busy slot is worth telling the clicking page about; during
            // shutdown the page simply loses the Pi.
            if let (ClaimRefused::Busy, Some(attempt)) = (&refused, attempt) {
                push_bounded(&mut state.outcomes, LastBuild { phase: "refused", error: None, attempt: Some(attempt.clone()) });
                // Stamped like every change, so a status read after it is newer.
                self.publish(hub, &mut state, "refused", |view| view.attempt = Some(attempt));
            }
            return Err(refused);
        }
        let cancel = Arc::new(AtomicBool::new(false));
        state.running = true;
        state.routes = 0;
        state.total = 0;
        state.routes_done = false;
        state.cancel = Some(cancel.clone());
        state.attempt = attempt;
        self.publish(hub, &mut state, "starting", |_| {});
        Ok(cancel)
    }

    fn progress(&self, hub: &sentryusb_ws::Hub, routes: u64, total: u64, routes_done: bool) {
        let mut state = self.state();
        state.routes = routes;
        state.total = total;
        state.routes_done = routes_done;
        self.publish(hub, &mut state, "progress", |_| {});
    }

    /// Frees the slot and announces how the build ended, in one step: a client
    /// that sees the event and then reads the status finds no build running.
    /// Returns the phase announced: a build that completed after its request
    /// went away or shutdown started is announced (and treated) as cancelled.
    fn finish(&self, hub: &sentryusb_ws::Hub, end: BuildOutcome) -> &'static str {
        let mut state = self.state();
        // The last word on a build: one whose request went away or whose
        // server is stopping did not complete, even if its file did.
        let cancelled = state.stopping || state.cancel.as_ref().is_some_and(|c| c.load(Ordering::SeqCst));
        let end = match end {
            BuildOutcome::Complete(_) if cancelled => BuildOutcome::Cancelled,
            end => end,
        };
        state.running = false;
        state.cancel = None;
        let phase = match &end {
            BuildOutcome::Complete(_) => "complete",
            BuildOutcome::Cancelled => "cancelled",
            BuildOutcome::Failed(_) => "error",
        };
        let last = LastBuild {
            phase,
            error: match &end {
                BuildOutcome::Failed(e) => Some(e.clone()),
                _ => None,
            },
            attempt: state.attempt.take(),
        };
        if last.attempt.is_some() {
            push_bounded(&mut state.outcomes, last.clone());
        }
        let attempt = last.attempt.clone();
        state.last = Some(last);
        self.publish(hub, &mut state, phase, |view| {
            // The final event names the click it answers.
            view.attempt = attempt;
            match end {
                BuildOutcome::Complete(bytes) => view.bytes = Some(bytes),
                BuildOutcome::Cancelled => {}
                BuildOutcome::Failed(e) => view.error = Some(e),
            }
        });
        drop(state);
        self.build_ended.notify_waiters();
        phase
    }

    /// Returns once no build and no download sender is running. Shutdown
    /// waits on it so work whose request already went away still stops
    /// before the process exits.
    pub async fn idle(&self) {
        loop {
            let ended = self.build_ended.notified();
            tokio::pin!(ended);
            ended.as_mut().enable();
            {
                let state = self.state();
                if !state.running && state.senders == 0 {
                    return;
                }
            }
            ended.await;
        }
    }

    /// Counts a finished export as being sent until the permit is dropped.
    fn begin_sender(self: &Arc<Self>) -> SenderRunning {
        self.state().senders += 1;
        SenderRunning(self.clone())
    }

    fn begin_stream(self: &Arc<Self>) -> StreamPermit {
        self.state().streaming += 1;
        StreamPermit(self.clone())
    }

    /// Server shutdown: refuse new builds and stop the running one at its next cancel check.
    pub fn begin_shutdown(&self) {
        let mut state = self.state();
        state.stopping = true;
        if let Some(cancel) = &state.cancel {
            cancel.store(true, Ordering::SeqCst);
        }
    }

    fn snapshot(&self) -> ExportView {
        let state = self.state();
        let mut view = self.view(&state, None);
        if let Some(last) = &state.last {
            view.last_phase = Some(last.phase);
            view.last_error = last.error.clone();
            view.last_attempt = last.attempt.clone();
        }
        view.outcomes = state.outcomes.iter().cloned().collect();
        view
    }

    /// What a download request would get now, without claiming anything.
    fn availability(&self) -> Result<(), ClaimRefused> {
        let state = self.state();
        if state.stopping {
            Err(ClaimRefused::Stopping)
        } else if state.running || state.streaming > 0 || state.senders > 0 {
            Err(ClaimRefused::Busy)
        } else {
            Ok(())
        }
    }
}

/// Returns true for a fresh archive status whose phase is `archiving`.
pub fn is_archiving() -> bool {
    match read_archive_status() {
        Some(v) => v.get("phase").and_then(|p| p.as_str()) == Some("archiving"),
        None => false,
    }
}

/// Reads archive status and removes it when older than 120 seconds.
fn read_archive_status() -> Option<serde_json::Value> {
    const STATUS: &str = "/tmp/archive_status.json";
    let meta = std::fs::metadata(STATUS).ok()?;
    if let Ok(modified) = meta.modified() {
        if let Ok(age) = std::time::SystemTime::now().duration_since(modified) {
            if age > std::time::Duration::from_secs(120) {
                let _ = std::fs::remove_file(STATUS);
                return None;
            }
        }
    }
    let data = std::fs::read_to_string(STATUS).ok()?;
    serde_json::from_str(&data).ok()
}

/// Shell preamble shared with archiveloop's keep-awake management.
pub(crate) const AWAKE_PREAMBLE: &str = r#"source /root/bin/envsetup.sh 2>/dev/null || true
declare -F log > /dev/null 2>&1 || {
  function log { echo "$(date): $*" >> "${LOG_FILE:-/mutable/archiveloop.log}" 2>/dev/null || true; }
  export -f log
}
export KEEP_AWAKE_PID_FILE=/tmp/keep_awake_nudge_pid
"#;

pub(crate) fn shell_quote(s: &str) -> String {
    let escaped = s.replace('\'', r#"'\''"#);
    format!("'{}'", escaped)
}

/// Launches `awake_start` with optional expiry metadata.
pub(crate) fn start_keep_awake_with(reason: &str, expires_at_unix: Option<i64>) {
    let mut script = AWAKE_PREAMBLE.to_string();
    script.push_str(&format!("export KEEP_AWAKE_REASON={}\n", shell_quote(reason)));
    if let Some(ts) = expires_at_unix {
        script.push_str(&format!("export KEEP_AWAKE_EXPIRES_AT={}\n", ts));
    }
    script.push_str("/root/bin/awake_start");
    tokio::spawn(async move {
        if let Err(e) = sentryusb_shell::run("/bin/bash", &["-c", &script]).await {
            tracing::warn!("[drives] awake_start failed: {}", e);
        }
    });
}

pub(crate) fn stop_keep_awake_bg() {
    let script = format!("{}/root/bin/awake_stop", AWAKE_PREAMBLE);
    tokio::spawn(async move {
        if let Err(e) = sentryusb_shell::run("/bin/bash", &["-c", &script]).await {
            tracing::warn!("[drives] awake_stop failed: {}", e);
        }
    });
}

fn start_keep_awake(reason: &'static str) {
    start_keep_awake_with(reason, None);
}

fn stop_keep_awake() {
    stop_keep_awake_bg();
}

#[derive(Deserialize, Default)]
pub struct ProcessQuery {
    #[serde(default)]
    archive_cycle: Option<String>,
    #[serde(default)]
    post_archive: Option<String>,
}

#[derive(Deserialize, Default)]
pub struct ProcessBody {
    #[serde(default)]
    pub clips_dir: Option<String>,
    #[serde(default)]
    pub throttle_ms: Option<u64>,
}

/// Serves cached JSON verbatim, preserving field order and avoiding reserialization.
fn cached_json_response(body: String) -> axum::response::Response {
    use axum::http::header;
    use axum::response::IntoResponse;
    ([(header::CONTENT_TYPE, "application/json")], body).into_response()
}

#[derive(Deserialize, Default)]
pub struct DriveListQuery {
    limit: Option<usize>, page: Option<usize>, from: Option<String>, to: Option<String>,
    tag: Option<String>, min_distance: Option<f64>, sort: Option<String>,
}

/// The drive list as read from its JSON, kept until the list changes. Each
/// page request used to parse the whole list (about 2 MB for 1,500 drives)
/// to return 25 of them.
struct ParsedDriveList {
    revision: String,
    drives: Vec<sentryusb_drives::types::DriveSummary>,
    tags: std::collections::BTreeSet<String>,
}

fn parsed_drive_list(revision: &str, json: &str) -> anyhow::Result<std::sync::Arc<ParsedDriveList>> {
    static LAST: std::sync::Mutex<Option<std::sync::Arc<ParsedDriveList>>> = std::sync::Mutex::new(None);
    if let Some(last) = LAST.lock().unwrap().as_ref() {
        if last.revision == revision { return Ok(last.clone()); }
    }
    let drives: Vec<sentryusb_drives::types::DriveSummary> = serde_json::from_str(json)?;
    let tags = drives.iter().flat_map(|drive| drive.tags.iter().cloned()).collect();
    let parsed = std::sync::Arc::new(ParsedDriveList { revision: revision.to_string(), drives, tags });
    *LAST.lock().unwrap() = Some(parsed.clone());
    Ok(parsed)
}

fn drive_list_page(json: &str, query: &DriveListQuery) -> anyhow::Result<serde_json::Value> {
    use std::hash::{Hash, Hasher};
    let mut fingerprint = std::collections::hash_map::DefaultHasher::new();
    json.hash(&mut fingerprint);
    let revision = format!("{:016x}",fingerprint.finish());
    let parsed = parsed_drive_list(&revision, json)?;
    let tags = &parsed.tags;
    let mut matching: Vec<&sentryusb_drives::types::DriveSummary> = parsed.drives.iter().filter(|drive| {
        query.from.as_ref().is_none_or(|from| &drive.start_time >= from)
            && query.to.as_ref().is_none_or(|to| &drive.start_time < to)
            && query.tag.as_ref().is_none_or(|tag| drive.tags.contains(tag))
            && query.min_distance.is_none_or(|min| drive.distance_mi >= min)
    }).collect();
    matching.sort_by(|a,b| if query.sort.as_deref() == Some("asc") { a.start_time.cmp(&b.start_time) } else { b.start_time.cmp(&a.start_time) });
    let mut mi=0.0; let mut km=0.0; let mut duration=0i64; let mut fsd_ms=0i64;
    let mut fsd_mi=0.0; let mut fsd_km=0.0; let mut events=0i32; let mut ap_ms=0i64;
    let mut sei_km=0.0; let mut ap_km=0.0; let mut imported=0usize;
    for drive in &matching {
        mi+=drive.distance_mi; km+=drive.distance_km; duration+=drive.duration_ms;
        if drive.source.as_deref().is_some_and(|source| source != "sei") { imported+=1; continue }
        if drive.summon { continue }
        sei_km+=drive.distance_km; fsd_ms+=drive.fsd_engaged_ms; fsd_mi+=drive.fsd_distance_mi;
        fsd_km+=drive.fsd_distance_km; events+=drive.fsd_disengagements;
        ap_ms+=drive.autosteer_engaged_ms+drive.tacc_engaged_ms;
        ap_km+=drive.autosteer_distance_km+drive.tacc_distance_km;
    }
    let total=matching.len(); let limit=query.limit.unwrap_or(10).clamp(1,100);
    let page=query.page.unwrap_or(1).max(1).min(total.div_ceil(limit).max(1));
    let drives: Vec<_> = matching.into_iter().skip((page-1)*limit).take(limit).cloned().collect();
    Ok(serde_json::json!({ "drives":drives, "tags":tags, "total":total, "page":page, "limit":limit, "revision":revision, "capabilities": { "additiveTags": true },
        "stats": { "count":total, "totalDistanceMi":mi, "totalDistanceKm":km, "totalDurationMs":duration,
            "fsdEngagedMs":fsd_ms, "fsdDistanceMi":fsd_mi, "fsdDistanceKm":fsd_km,
            "fsdPercent":if sei_km>0.0 { fsd_km/sei_km*100.0 } else {0.0},
            "fsdDisengagements":events, "autopilotEngagedMs":ap_ms,
            "autopilotPercent":if sei_km>0.0 { ap_km/sei_km*100.0 } else {0.0}, "tessieCount":imported }
    }))
}

/// Legacy callers can still read the complete list; the history UI uses bounded pages.
pub async fn list_drives(State(state): State<AppState>, Query(query): Query<DriveListQuery>) -> axum::response::Response {
    use axum::response::IntoResponse;
    let store = state.drives.store.clone();
    match tokio::task::spawn_blocking(move || -> anyhow::Result<String> {
        let json=store.get_cached_drives_json()?;
        if query.limit.is_some() { Ok(serde_json::to_string(&drive_list_page(&json,&query)?)?) } else { Ok(json) }
    }).await {
        Ok(Ok(json)) => cached_json_response(json),
        Ok(Err(error)) => crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &error.to_string()).into_response(),
        Err(_) => crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, "drive list task failed").into_response(),
    }
}

/// GET /api/drives/clip-ids: `{"<startTime>": ["<clip id>", ...]}`, each
/// drive's Sentry Cloud clip ids for merging with cloud drives. Kept out of
/// the drive list because ~34k 64-hex ids barely compress. Revalidate with
/// If-None-Match; an unchanged library answers 304.
pub async fn drive_clip_ids(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    let store = state.drives.store.clone();
    match tokio::task::spawn_blocking(move || store.drive_clip_ids_json()).await {
        Ok(Ok((etag, json))) => clip_ids_response(
            &etag,
            json,
            headers.get(axum::http::header::IF_NONE_MATCH),
        ),
        Ok(Err(error)) => crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &error.to_string()).into_response(),
        Err(_) => crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, "clip ids task failed").into_response(),
    }
}

fn clip_ids_response(
    etag: &str,
    json: std::sync::Arc<String>,
    if_none_match: Option<&axum::http::HeaderValue>,
) -> axum::response::Response {
    use axum::http::header;
    use axum::response::IntoResponse;
    let matches = if_none_match
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.split(',').map(str::trim).any(|tag| tag == etag || tag == "*"));
    let headers = [
        (header::ETAG, etag.to_string()),
        (header::CACHE_CONTROL, "no-cache".to_string()),
    ];
    if matches {
        return (StatusCode::NOT_MODIFIED, headers).into_response();
    }
    (
        StatusCode::OK,
        headers,
        [(header::CONTENT_TYPE, "application/json")],
        json.as_str().to_string(),
    )
        .into_response()
}

/// Resolves a drive from BLOB-free summaries, then decodes only its route files.
pub async fn single_drive(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> (StatusCode, Json<serde_json::Value>) {
    // Grouping and BLOB decoding must not stall the async reactor.
    let store = state.drives.store.clone();
    tokio::task::spawn_blocking(move || single_drive_blocking(store, id))
        .await
        .unwrap_or_else(|_| {
            crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, "drive detail task failed")
        })
}

fn single_drive_blocking(
    store: std::sync::Arc<sentryusb_drives::DriveStore>,
    id: String,
) -> (StatusCode, Json<serde_json::Value>) {
    let source_revision=match store.mutable_route_source_revision() {
        Ok(revision)=>revision,
        Err(error)=>return crate::json_error(StatusCode::INTERNAL_SERVER_ERROR,&error.to_string()),
    };
    let tags=match store.get_all_drive_tags() {
        Ok(tags)=>tags,
        Err(error)=>return crate::json_error(StatusCode::INTERNAL_SERVER_ERROR,&error.to_string()),
    };
    // Resolve summary, file membership and bounded parent spans in one grouping
    // pass. A parked following clip may bound this drive without belonging to it.
    let selected=match store.resolve_drive_selection_cached(&id,&tags) {
        Ok(Some(selected))=>selected,
        Ok(None)=>return crate::json_error(StatusCode::NOT_FOUND,"drive selection not found or ambiguous"),
        Err(error)=>return crate::json_error(StatusCode::INTERNAL_SERVER_ERROR,&error.to_string()),
    };
    let idx=selected.index;
    let clip_ids=selected.clip_ids;
    let files=selected.files;
    let spans=selected.clip_spans_ms;
    let summary=Some(selected.summary);

    let file_refs: Vec<&str> = files.iter().map(|s| s.as_str()).collect();
    let file_count = file_refs.len();

    let built=store.with_routes_by_files(&file_refs, |routes| {
        (
            routes.len(),
            // Scope shared clips to the requested park-split segment.
            grouper::build_single_drive_from_clips_with_spans(
                routes,
                idx as i32,
                &tags,
                summary.as_ref().map(|s| s.start_time.as_str()),
                Some(&spans),
            ),
        )
    });
    if store.mutable_route_source_revision().ok()!=Some(source_revision) {
        return crate::json_error(StatusCode::CONFLICT,"drive changed while loading; refresh and retry");
    }
    match built {
        Ok((_, Some(mut drive))) => {
            drive.clip_ids = clip_ids;
            if let Some(s) = summary.as_ref() {
                // Keep per-point fields from the BLOB walk and headline fields canonical.
                drive.distance_mi = s.distance_mi;
                drive.distance_km = s.distance_km;
                drive.avg_speed_mph = s.avg_speed_mph;
                drive.max_speed_mph = s.max_speed_mph;
                drive.avg_speed_kmh = s.avg_speed_kmh;
                drive.max_speed_kmh = s.max_speed_kmh;
                drive.fsd_engaged_ms = s.fsd_engaged_ms;
                drive.fsd_disengagements = s.fsd_disengagements;
                drive.fsd_accel_pushes = s.fsd_accel_pushes;
                drive.fsd_percent = s.fsd_percent;
                drive.fsd_distance_km = s.fsd_distance_km;
                drive.fsd_distance_mi = s.fsd_distance_mi;
                drive.autosteer_engaged_ms = s.autosteer_engaged_ms;
                drive.autosteer_percent = s.autosteer_percent;
                drive.autosteer_distance_km = s.autosteer_distance_km;
                drive.autosteer_distance_mi = s.autosteer_distance_mi;
                drive.tacc_engaged_ms = s.tacc_engaged_ms;
                drive.tacc_percent = s.tacc_percent;
                drive.tacc_distance_km = s.tacc_distance_km;
                drive.tacc_distance_mi = s.tacc_distance_mi;
                drive.assisted_percent = s.assisted_percent;
                // The detail builder now receives those same bounded spans;
                // retain the canonical headline overlay with the other totals.
                drive.duration_ms = s.duration_ms;
                // Summon classification requires summary segment bounds.
                drive.summon = s.summon;
                if s.summon {
                    // Stats parity with Sentry-Drive: a detected Summon
                    // emits no FSD events. Every numeric FSD/Autosteer/
                    // TACC field is already zeroed by the overlay above
                    // (the summary path zeroes them at the source), but
                    // fsd_events comes from the full-BLOB walk and would
                    // otherwise plot a phantom disengagement where the
                    // car parked itself. The per-point fsd_states array
                    // is deliberately KEPT as raw evidence.
                    drive.fsd_events.clear();
                }
            }
            (
                StatusCode::OK,
                Json({
                    let mut value = serde_json::to_value(drive).unwrap_or_default();
                    if let (Some(summary), Some(object)) = (summary.as_ref(), value.as_object_mut()) {
                        if let Some(fields) = serde_json::to_value(summary).ok().and_then(|v| v.as_object().cloned()) {
                            for (key, field) in fields {
                                if !matches!(key.as_str(), "startPoint" | "endPoint") { object.insert(key, field); }
                            }
                        }
                    }
                    value
                }),
            )
        }
        Ok((rows_fetched, None)) => crate::json_error(
            StatusCode::NOT_FOUND,
            &format!(
                "drive not found: id={} idx={} requested {} files, DB returned {} rows, builder returned None",
                id, idx, file_count, rows_fetched
            ),
        ),
        Err(e) => crate::json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("with_routes_by_files failed: {}", e),
        ),
    }
}

/// Lists cached route overviews, downsampled to `max_points` (2–2000).
pub async fn all_routes(
    State(state): State<AppState>,
    Query(q): Query<AllRoutesQuery>,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    let max_points = q.max_points.unwrap_or(500).clamp(2, 2000);
    // Cached; a miss runs the grouper over all routes, so keep it off the reactor.
    let store = state.drives.store.clone();
    let starts = q.starts.map(|value| value.split(',').filter(|s| !s.is_empty()).map(str::to_owned).collect::<Vec<_>>());
    if starts.as_ref().is_some_and(|items| items.len() > 20 || items.iter().any(|key| key.len() > 40)) {
        return crate::json_error(StatusCode::BAD_REQUEST, "at most 20 valid start times are allowed").into_response();
    }
    match tokio::task::spawn_blocking(move || match starts {
        Some(starts) => store.get_route_previews_json(&starts, max_points.min(100)),
        None => store.get_cached_route_overviews_json(max_points),
    }).await {
        Ok(Ok(json)) => cached_json_response(json),
        Ok(Err(e)) => {
            crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()).into_response()
        }
        Err(e) => crate::json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("routes task: {}", e),
        )
        .into_response(),
    }
}

#[derive(Deserialize, Default)]
pub struct AllRoutesQuery {
    pub starts: Option<String>,
    #[serde(default)]
    pub max_points: Option<usize>,
}

/// GET /api/drives/tags — list all tags
pub async fn list_tags(
    State(state): State<AppState>,
) -> (StatusCode, Json<serde_json::Value>) {
    let store = state.drives.store.clone();
    match tokio::task::spawn_blocking(move || store.get_all_tag_names()).await {
        Ok(Ok(tags)) => (StatusCode::OK, Json(serde_json::to_value(tags).unwrap_or_default())),
        Ok(Err(e)) => crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
        Err(e) => {
            crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &format!("tags task: {}", e))
        }
    }
}

/// GET /api/drives/process and GET /api/drives/status — processing status
pub async fn processing_status(
    State(state): State<AppState>,
) -> (StatusCode, Json<serde_json::Value>) {
    let status = state.drives.processor.get_status().await;
    let importing = state.drives.importing.load(Ordering::SeqCst);

    let mut resp = serde_json::json!({
        "running":   status.running,
        "process_eta_seconds": status.eta_seconds,
        "process_eta_state": status.eta_state,
        "process_job_id": status.job_id,
        "process_started_at": status.started_at,
        "process_sampled_at": status.sampled_at,
        "importing": importing,
        "archiving": is_archiving(),
        "archive_work_running": sentryusb_drives::archive_control::ArchiveWorkGuard::is_running(),
    });

    if status.total_files > 0 {
        resp["process_current"] = status.processed_files.into();
        resp["process_total"]   = status.total_files.into();
    }

    // Include archiveloop progress in the dashboard status.
    if let Some(archive) = read_archive_status() {
        if let Some(obj) = archive.as_object() {
            for (k, v) in obj {
                resp[k] = v.clone();
            }
        }
    }

    let control = sentryusb_drives::archive_control::ArchiveControl::default();
    resp["archive_cycle"] = match control.active_cycle() {
        Some(id) => serde_json::json!({"id": id, "cancelling": control.cancelled()}),
        None => serde_json::Value::Null,
    };

    (StatusCode::OK, Json(resp))
}

/// Returns lock-free v1→v2 aggregate-backfill progress for UI polling.
pub async fn migration_status(
    State(_state): State<AppState>,
) -> (StatusCode, Json<serde_json::Value>) {
    let s = sentryusb_drives::migration_status();
    let pct = if s.total > 0 {
        let raw = 100.0 * (s.done as f64) / (s.total as f64);
        if raw > 100.0 { 100.0 } else { raw }
    } else {
        0.0
    };
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "active": s.active,
            "done": s.done,
            "total": s.total,
            "pct": pct,
            "error": s.error,
            "disk_full": s.disk_full,
        })),
    )
}

/// Starts processing new clips. `post_archive=1` delegates keep-awake and
/// archive coordination to archiveloop.
pub async fn process_files(
    State(state): State<AppState>,
    Query(q): Query<ProcessQuery>,
) -> (StatusCode, Json<serde_json::Value>) {
    if let Some(cycle) = &q.archive_cycle {
        if sentryusb_drives::archive_control::ArchiveControl::default().active_cycle().as_ref() != Some(cycle) {
            return crate::json_error(StatusCode::CONFLICT, "archive cycle has already ended");
        }
    }
    if sentryusb_drives::archive_control::ArchiveControl::default().cancelled() {
        return crate::json_error(StatusCode::CONFLICT, "archive cycle is being cancelled");
    }
    if state.drives.importing.load(Ordering::SeqCst) {
        return crate::json_error(
            StatusCode::CONFLICT,
            "drive data import in progress — please wait until it finishes",
        );
    }
    let post_archive = q.post_archive.as_deref() == Some("1");
    if !post_archive && is_archiving() {
        return crate::json_error(
            StatusCode::CONFLICT,
            "archive is currently running — please wait until it finishes",
        );
    }
    // Claim the processor BEFORE responding. Checking is_running() here and
    // letting the spawned task claim it later leaves a window where the
    // caller has been told "started" but the flag is still false —
    // post-archive-process.sh polls immediately and reads that as "already
    // done", which let archiveloop unmount /mnt/archive out from under a
    // live pass. The cheap rejections above run first so no early return
    // can leave a reservation dangling.
    if !state.drives.processor.try_reserve() {
        return crate::json_error(StatusCode::CONFLICT, "processing already in progress");
    }

    let processor = state.drives.processor.clone();
    tokio::spawn(async move {
        if !post_archive {
            register_keep_awake_want("processor");
            start_keep_awake("Drive Processing");
        }
        let result = processor.process_new_reserved().await;
        if !post_archive {
            release_keep_awake_want("processor");
            stop_keep_awake();
        }
        if let Err(e) = result {
            tracing::warn!("drive processing error: {}", e);
        }
    });
    crate::json_ok()
}

/// POST /api/drives/reprocess — reprocess all clips
pub async fn reprocess_all(
    State(state): State<AppState>,
) -> (StatusCode, Json<serde_json::Value>) {
    if sentryusb_drives::archive_control::ArchiveControl::default().cancelled() {
        return crate::json_error(StatusCode::CONFLICT, "archive cycle is being cancelled");
    }
    if state.drives.processor.is_running() {
        return crate::json_error(StatusCode::CONFLICT, "processing already in progress");
    }
    if state.drives.importing.load(Ordering::SeqCst) {
        return crate::json_error(
            StatusCode::CONFLICT,
            "drive data import in progress — please wait until it finishes",
        );
    }
    if is_archiving() {
        return crate::json_error(
            StatusCode::CONFLICT,
            "archive is currently running — please wait until it finishes",
        );
    }

    let processor = state.drives.processor.clone();
    tokio::spawn(async move {
        register_keep_awake_want("processor");
        start_keep_awake("Drive Processing");
        let result = processor.reprocess_all().await;
        release_keep_awake_want("processor");
        stop_keep_awake();
        if let Err(e) = result {
            tracing::warn!("drive reprocessing error: {}", e);
        }
    });
    crate::json_ok()
}

/// Re-extracts only clips that may contain missing summon evidence.
pub async fn check_summon(
    State(state): State<AppState>,
) -> (StatusCode, Json<serde_json::Value>) {
    if sentryusb_drives::archive_control::ArchiveControl::default().cancelled() {
        return crate::json_error(StatusCode::CONFLICT, "archive cycle is being cancelled");
    }
    if state.drives.processor.is_running() {
        return crate::json_error(StatusCode::CONFLICT, "processing already in progress");
    }
    if state.drives.importing.load(Ordering::SeqCst) {
        return crate::json_error(
            StatusCode::CONFLICT,
            "drive data import in progress — please wait until it finishes",
        );
    }
    if is_archiving() {
        return crate::json_error(
            StatusCode::CONFLICT,
            "archive is currently running — please wait until it finishes",
        );
    }

    let processor = state.drives.processor.clone();
    tokio::spawn(async move {
        register_keep_awake_want("processor");
        start_keep_awake("Drive Processing");
        let result = processor.check_summon().await;
        release_keep_awake_want("processor");
        stop_keep_awake();
        if let Err(e) = result {
            tracing::warn!("summon check error: {}", e);
        }
    });
    crate::json_ok()
}

/// Returns cached aggregate stats with a live processed-file count.
pub async fn drive_stats(
    State(state): State<AppState>,
) -> (StatusCode, Json<serde_json::Value>) {
    // spawn_blocking: cache misses run the grouper — see list_drives.
    let store = state.drives.store.clone();
    let result =
        match tokio::task::spawn_blocking(move || store.get_cached_drive_stats_json()).await {
            Ok(r) => r,
            Err(e) => {
                return crate::json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &format!("drive stats task failed: {}", e),
                );
            }
        };
    match result {
        Ok(json) => match serde_json::from_str::<serde_json::Value>(&json) {
            Ok(mut v) => {
                v["processed_count"] = state.drives.store.processed_count().into();
                (StatusCode::OK, Json(v))
            }
            Err(e) => crate::json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                &format!("drive stats cache parse: {}", e),
            ),
        },
        Err(e) => crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    }
}

/// Returns FSD analytics; week uses the cache, while day/all use live summaries.
pub async fn fsd_analytics(
    State(state): State<AppState>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    let period = params
        .get("period")
        .map(|s| s.as_str())
        .unwrap_or("week");
    let period = match period {
        "day" | "week" | "all" => period,
        _ => "week",
    };

    if period == "week" {
        // spawn_blocking: cache misses run the grouper — see list_drives.
        let store = state.drives.store.clone();
        return match tokio::task::spawn_blocking(move || store.get_cached_fsd_analytics_json())
            .await
        {
            Ok(Ok(json)) => cached_json_response(json),
            Ok(Err(e)) => {
                crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()).into_response()
            }
            Err(e) => crate::json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                &format!("fsd analytics task failed: {}", e),
            )
            .into_response(),
        };
    }

    // Day/all are O(routes) through BLOB-free summaries.
    let store = state.drives.store.clone();
    let period_owned = period.to_string();
    let result = tokio::task::spawn_blocking(move || {
        store.with_route_summaries(|summaries| {
            sentryusb_drives::grouper::fsd_analytics_from_summaries_for_period(
                summaries,
                &period_owned,
            )
        })
    })
    .await;
    match result {
        Ok(Ok(analytics)) => match serde_json::to_value(&analytics) {
            Ok(v) => (StatusCode::OK, Json(v)).into_response(),
            Err(e) => crate::json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                &format!("fsd analytics serialize: {}", e),
            )
            .into_response(),
        },
        Ok(Err(e)) => {
            crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()).into_response()
        }
        Err(e) => crate::json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("fsd analytics task: {}", e),
        )
        .into_response(),
    }
}

/// Returns live safety analytics from BLOB-free summaries.
pub async fn safety_analytics(
    State(state): State<AppState>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    let period = params.get("period").map(|s| s.as_str()).unwrap_or("month");
    let period = match period {
        "day" | "week" | "month" | "all" => period,
        _ => "month",
    };

    let store = state.drives.store.clone();
    let period_owned = period.to_string();
    let result = tokio::task::spawn_blocking(move || {
        store.with_route_summaries(|summaries| {
            sentryusb_drives::grouper::safety_analytics_from_summaries_for_period(
                summaries,
                &period_owned,
            )
        })
    })
    .await;
    match result {
        Ok(Ok(analytics)) => match serde_json::to_value(&analytics) {
            Ok(v) => (StatusCode::OK, Json(v)).into_response(),
            Err(e) => crate::json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                &format!("safety analytics serialize: {}", e),
            )
            .into_response(),
        },
        Ok(Err(e)) => {
            crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()).into_response()
        }
        Err(e) => crate::json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("safety analytics task: {}", e),
        )
        .into_response(),
    }
}

const EXPORT_PREFIX: &str = ".drive-data-export-";
/// Older exports were left in RAM-backed /tmp under this fixed name.
const LEGACY_EXPORT_PATH: &str = "/tmp/drive-data-export.json";

/// Exports can be hundreds of MB, so they stage on the data disk, never RAM-backed
/// /tmp. A read-only data disk makes the export fail instead of falling back to RAM.
fn export_dir() -> std::path::PathBuf {
    let backing = std::path::Path::new("/backingfiles");
    if backing.is_dir() { backing.to_path_buf() } else { std::env::temp_dir() }
}

/// A name per request, so concurrent downloads never share or delete each other's file.
fn export_temp_path() -> String {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    export_dir()
        .join(format!("{}{}-{}-{}.json", EXPORT_PREFIX, std::process::id(), nanos, seq))
        .to_string_lossy()
        .into_owned()
}

/// Removes an export and its partial file. A file already gone is fine; any
/// other failure is logged and returned (its space stays in use).
fn remove_export_files(path: &str) -> std::io::Result<()> {
    let mut result = Ok(());
    for file in [path.to_string(), format!("{}.tmp", path)] {
        if let Err(e) = std::fs::remove_file(&file) {
            if e.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!("could not remove drive-data export {}: {}", file, e);
                if result.is_ok() {
                    result = Err(e);
                }
            }
        }
    }
    result
}

/// Removes exports a crashed daemon left behind, plus the legacy /tmp file.
/// Call at startup only, before any download can be in flight.
pub fn remove_leftover_exports() {
    let _ = remove_export_files(LEGACY_EXPORT_PATH);
    remove_leftover_exports_in(&export_dir());
}

fn remove_leftover_exports_in(dir: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        if entry.file_name().to_string_lossy().starts_with(EXPORT_PREFIX) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

#[derive(Deserialize)]
pub struct DownloadQuery {
    /// Optional id the web page picks per click, echoed in the build's events
    /// (or in a `refused` event) so the page knows whether its click started
    /// the build.
    attempt: Option<String>,
}

/// Builds the drive-data JSON on disk, then streams it. One export at a time,
/// from its build until its download ends: another request gets 409, 503 once
/// shutdown starts or while an update installs. The build reports on the
/// `drive_export` hub channel (`starting`, `progress`, then one of `complete`,
/// `cancelled` or `error`; `refused` for a turned-away `attempt`) and through
/// `export_status`. If the request goes away before the build ends (client
/// gone, server stopping), the build stops at its next cancel check: every
/// row, every write, between phases (a single file operation already running
/// finishes first).
/// Clients that accept gzip get it at the fastest level: the router's layer
/// (level 6) took about 110 s for a 380 MB export on a Radxa Zero 3.
pub async fn download_data(
    State(state): State<AppState>,
    Query(q): Query<DownloadQuery>,
    version: axum::http::Version,
    headers: axum::http::HeaderMap,
    chosen: Option<axum::Extension<ExportEncoding>>,
) -> axum::response::Response {
    let fallback = ExportEncoding { gzip: false, identity_refused: false };
    let Some(enc) = chosen.map(|c| c.0).or_else(|| ExportEncoding::of(&headers, version)) else {
        return export_error(StatusCode::NOT_ACCEPTABLE, NOT_ACCEPTABLE_MESSAGE, fallback).await;
    };
    // A build writes to the backing drive: it waits for an update being
    // installed, and the update waits for it (held until the build ends).
    let Some(work) = sentryusb_drives::archive_control::ArchiveWorkGuard::try_begin() else {
        return ClaimRefused::Updating.response(enc).await;
    };
    let status = state.drives.export.clone();
    let cancel = match status.claim(&state.hub, clean_attempt(q.attempt)) {
        Ok(cancel) => cancel,
        Err(refused) => return refused.response(enc).await,
    };
    export_download(state.drives.store.clone(), state.hub.clone(), status, cancel, export_temp_path(), enc, Some(work)).await
}

/// An attempt id is echoed to every page, so only short plain ids are kept.
fn clean_attempt(attempt: Option<String>) -> Option<String> {
    attempt.filter(|a| {
        !a.is_empty() && a.len() <= 64 && a.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    })
}

impl ClaimRefused {
    fn status(&self) -> StatusCode {
        match self {
            ClaimRefused::Busy => StatusCode::CONFLICT,
            ClaimRefused::Stopping | ClaimRefused::Updating => StatusCode::SERVICE_UNAVAILABLE,
        }
    }

    fn message(&self) -> &'static str {
        match self {
            ClaimRefused::Busy => "Another drive data export is still being built or downloaded. Try again when it finishes.",
            ClaimRefused::Stopping => "Sentry USB is stopping.",
            ClaimRefused::Updating => "A Sentry USB update is being installed. Try again later.",
        }
    }

    /// The refusal reply. A busy refusal says so in `phase`, so the page can
    /// tell it from a failed build.
    async fn response(&self, enc: ExportEncoding) -> axum::response::Response {
        let mut body = serde_json::json!({"error": self.message()});
        if matches!(self, ClaimRefused::Busy) {
            body["phase"] = "refused".into();
        }
        export_error_body(self.status(), body, enc).await
    }
}

/// How one download request is answered: gzip at the fastest level, or plain.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ExportEncoding {
    gzip: bool,
    /// The client refused plain (`identity;q=0`): even small error bodies go gzipped.
    identity_refused: bool,
}

impl ExportEncoding {
    /// None when neither plain nor gzip is acceptable.
    fn of(headers: &axum::http::HeaderMap, version: axum::http::Version) -> Option<Self> {
        let codings = accept_encoding(headers);
        // Plain is fine unless refused by name, or by `*` without a name.
        let identity = allowed(&codings, &["identity"]).unwrap_or(true);
        let gzip = allowed(&codings, &["gzip", "x-gzip"]).unwrap_or(false);
        if version <= axum::http::Version::HTTP_10 {
            // HTTP/1.0 ends a body of unknown length by closing the
            // connection, so a cut download would look complete: it gets the
            // plain file with its Content-Length, or nothing.
            return identity.then_some(Self { gzip: false, identity_refused: false });
        }
        (identity || gzip).then_some(Self { gzip, identity_refused: !identity })
    }
}

/// An error reply from the download routes: JSON, never stored by a cache,
/// gzipped when the client refused plain.
async fn export_error_body(code: StatusCode, body: serde_json::Value, enc: ExportEncoding) -> axum::response::Response {
    use axum::http::header;
    let mut bytes = serde_json::to_vec(&body).unwrap_or_default();
    let mut response = axum::response::Response::builder()
        .status(code)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::VARY, "accept-encoding");
    if enc.identity_refused {
        use tokio::io::AsyncReadExt;
        let mut gz = Vec::new();
        let encoded = async_compression::tokio::bufread::GzipEncoder::new(&bytes[..]).read_to_end(&mut gz).await;
        if encoded.is_ok() {
            bytes = gz;
            response = response.header(header::CONTENT_ENCODING, "gzip");
        }
    }
    response.body(axum::body::Body::from(bytes)).expect("static headers")
}

async fn export_error(code: StatusCode, message: &str, enc: ExportEncoding) -> axum::response::Response {
    export_error_body(code, serde_json::json!({"error": message}), enc).await
}

const NOT_ACCEPTABLE_MESSAGE: &str = "No acceptable content encoding: the export is sent plain or gzipped.";

/// HEAD on the download: the status and headers a GET would get now, without
/// building anything.
pub async fn download_data_head(
    State(state): State<AppState>,
    // Parsed like the GET's, so both reject the same malformed queries.
    Query(_query): Query<DownloadQuery>,
    version: axum::http::Version,
    headers: axum::http::HeaderMap,
    chosen: Option<axum::Extension<ExportEncoding>>,
) -> axum::response::Response {
    let enc = chosen.map(|c| c.0).or_else(|| ExportEncoding::of(&headers, version));
    let updating = sentryusb_drives::archive_control::update_active();
    download_head_for(&state.drives.export, enc, updating).await
}

async fn download_head_for(status: &ExportStatus, enc: Option<ExportEncoding>, updating: bool) -> axum::response::Response {
    use axum::http::header;
    let fallback = ExportEncoding { gzip: false, identity_refused: false };
    let Some(enc) = enc else {
        return export_error(StatusCode::NOT_ACCEPTABLE, NOT_ACCEPTABLE_MESSAGE, fallback).await;
    };
    let availability = if updating { Err(ClaimRefused::Updating) } else { status.availability() };
    if let Err(refused) = availability {
        return refused.response(enc).await;
    }
    let mut response = axum::response::Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::VARY, "accept-encoding")
        .header(header::CONTENT_DISPOSITION, "attachment; filename=\"drive-data.json\"");
    if enc.gzip {
        response = response.header(header::CONTENT_ENCODING, "gzip");
    }
    // Of unknown length (the GET's plain length is only known once built), so
    // no Content-Length: 0 is added.
    let body = axum::body::Body::from_stream(futures_util::stream::empty::<Result<axum::body::Bytes, std::io::Error>>());
    response.body(body).expect("static headers")
}

/// Whether Accept-Encoding allows gzip (or its alias x-gzip), directly or
/// through `*`. A `q=0` entry refuses, an explicit gzip entry outranks `*`, and
/// an entry whose q-value is not valid HTTP is ignored.
#[cfg(test)]
fn accepts_gzip(headers: &axum::http::HeaderMap) -> bool {
    ExportEncoding::of(headers, axum::http::Version::HTTP_11).is_some_and(|e| e.gzip)
}

/// Runs outside the server's compression layer, for GET and HEAD of the
/// download. The download picks its own encoding (gzip at the fastest level,
/// or plain), so the layer is handed exactly that choice: it never re-encodes
/// the export, and its own negotiation cannot turn a built export into a 406
/// after the fact. A request neither form satisfies gets 406 here, before
/// anything is built.
#[allow(clippy::result_large_err)] // axum's map_request contract
pub async fn export_encoding(
    mut req: axum::extract::Request,
) -> Result<axum::extract::Request, axum::response::Response> {
    use axum::http::Method;
    if req.uri().path() != "/api/drives/data/download" || !matches!(*req.method(), Method::GET | Method::HEAD) {
        return Ok(req);
    }
    let Some(enc) = ExportEncoding::of(req.headers(), req.version()) else {
        let fallback = ExportEncoding { gzip: false, identity_refused: false };
        return Err(export_error(StatusCode::NOT_ACCEPTABLE, NOT_ACCEPTABLE_MESSAGE, fallback).await);
    };
    let chosen = if enc.gzip { "gzip" } else { "identity" };
    req.headers_mut().insert(axum::http::header::ACCEPT_ENCODING, axum::http::HeaderValue::from_static(chosen));
    req.extensions_mut().insert(enc);
    Ok(req)
}

/// Accept-Encoding entries as (coding, allowed). An entry whose q-value is not
/// valid HTTP is left out.
fn accept_encoding(headers: &axum::http::HeaderMap) -> Vec<(String, bool)> {
    headers
        .get_all(axum::http::header::ACCEPT_ENCODING)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .filter_map(|item| {
            let mut parts = item.split(';').map(str::trim);
            let coding = parts.next().unwrap_or_default().to_ascii_lowercase();
            if coding.is_empty() {
                return None;
            }
            let allows = match parts.find_map(|p| p.strip_prefix("q=").or_else(|| p.strip_prefix("Q="))) {
                None => true,
                Some(q) => qvalue_allows(q.trim())?,
            };
            Some((coding, allows))
        })
        .collect()
}

/// A coding's weight: its own entry (the last one if repeated), else `*`;
/// None when neither is listed.
fn allowed(codings: &[(String, bool)], names: &[&str]) -> Option<bool> {
    let entry = |want: &dyn Fn(&str) -> bool| codings.iter().rev().find(|(c, _)| want(c)).map(|(_, a)| *a);
    entry(&|c| names.contains(&c)).or_else(|| entry(&|c| c == "*"))
}

/// RFC 9110 qvalue: `0` or `1`, optionally with up to three decimals (only
/// zeros after a `1`). Some(false) for a zero weight, None when not valid.
fn qvalue_allows(q: &str) -> Option<bool> {
    let (int, frac) = q.split_once('.').unwrap_or((q, ""));
    if frac.len() > 3 || !frac.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    match int {
        "0" => Some(frac.bytes().any(|b| b != b'0')),
        "1" if frac.bytes().all(|b| b == b'0') => Some(true),
        _ => None,
    }
}

/// How a build ended.
enum BuildOutcome {
    Complete(u64),
    Cancelled,
    Failed(String),
}

/// Owns a claimed build from the claim to the end of its task: removes the
/// export's files and then frees the slot and announces the end in one step.
/// Its Drop covers a task that never ran and (in unwinding builds) a panic; the
/// release profile aborts on panic, and then startup cleanup removes the files.
struct BuildEnd {
    status: Arc<ExportStatus>,
    hub: sentryusb_ws::Hub,
    path: String,
    finished: bool,
    /// Keeps an update from installing while the build writes; released when
    /// the build ends.
    _work: Option<sentryusb_drives::archive_control::ArchiveWorkGuard>,
}

impl BuildEnd {
    /// Returns the phase announced (see `ExportStatus::finish`) and, for a
    /// failed build, its error.
    fn finish(&mut self, outcome: BuildOutcome) -> (&'static str, Option<String>) {
        self.finished = true;
        // An opened handle keeps the export's data after its name is removed;
        // a name that cannot be removed would keep its space after the
        // download, so that build fails instead.
        // Whatever the ending, a leftover that cannot be removed is reported.
        let outcome = match (outcome, remove_export_files(&self.path)) {
            (outcome, Ok(())) => outcome,
            (BuildOutcome::Complete(_), Err(e)) => BuildOutcome::Failed(format!("could not remove the staged export file: {e}")),
            (BuildOutcome::Cancelled, Err(e)) => BuildOutcome::Failed(format!("export cancelled, but its staged file could not be removed: {e}")),
            (BuildOutcome::Failed(m), Err(e)) => BuildOutcome::Failed(format!("{m}; its staged file could not be removed: {e}")),
        };
        // This build's own error, not read back from the shared status, which a
        // next build may already have replaced.
        let error = match &outcome {
            BuildOutcome::Failed(m) => Some(m.clone()),
            _ => None,
        };
        (self.status.finish(&self.hub, outcome), error)
    }
}

impl Drop for BuildEnd {
    fn drop(&mut self) {
        if !self.finished {
            let _ = self.finish(BuildOutcome::Failed("the export stopped unexpectedly".into()));
        }
    }
}

/// Runs a build claimed with `status.claim()`, which returned `cancel`.
async fn export_download(
    store: Arc<DriveStore>,
    hub: sentryusb_ws::Hub,
    status: Arc<ExportStatus>,
    cancel: Arc<AtomicBool>,
    path: String,
    enc: ExportEncoding,
    work: Option<sentryusb_drives::archive_control::ArchiveWorkGuard>,
) -> axum::response::Response {
    use axum::http::header;
    use sentryusb_drives::json_compat::{ExportCancelled, ExportHooks};

    let sender_status = status.clone();
    let mut end = BuildEnd { status, hub, path, finished: false, _work: work };

    // Set when this request is dropped before the build ends.
    struct CancelOnDrop(Arc<AtomicBool>);
    impl Drop for CancelOnDrop {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }
    let _cancel_on_drop = CancelOnDrop(cancel.clone());

    let build = tokio::task::spawn_blocking(move || {
        let built = {
            let progress = |routes: u64, total: u64, routes_done: bool| {
                end.status.progress(&end.hub, routes, total, routes_done);
                #[cfg(test)]
                if let Some(arrived) = end.status.pause_at_first_progress.lock().unwrap().take() {
                    let (resume, resumed) = std::sync::mpsc::channel::<()>();
                    if arrived.send(resume).is_ok() {
                        let _ = resumed.recv_timeout(std::time::Duration::from_secs(10));
                    }
                }
            };
            store.export_json_to_file_with_hooks(
                &end.path,
                ExportHooks { progress: Some(&progress), cancel: Some(&*cancel) },
            )
        };
        let opened = built.and_then(|()| {
            let f = std::fs::File::open(&end.path)?;
            let len = f.metadata()?.len();
            Ok((f, len))
        });
        let outcome = match opened {
            Ok(_) if cancel.load(Ordering::SeqCst) => Err(BuildOutcome::Cancelled),
            Ok((f, len)) => Ok((f, len)),
            Err(e) if cancel.load(Ordering::SeqCst) || e.downcast_ref::<ExportCancelled>().is_some() => {
                Err(BuildOutcome::Cancelled)
            }
            Err(e) => Err(BuildOutcome::Failed(format!("{e:#}"))),
        };
        match outcome {
            Ok((f, len)) => {
                // Counted before the slot frees, so a new claim sees this download.
                let permit = end.status.begin_stream();
                match end.finish(BuildOutcome::Complete(len)) {
                    ("complete", _) => Ok((f, len, permit)),
                    ("cancelled", _) => Err("export cancelled".to_string()),
                    (_, error) => Err(error.unwrap_or_else(|| "export failed".to_string())),
                }
            }
            Err(outcome) => match end.finish(outcome) {
                ("cancelled", _) => Err("export cancelled".to_string()),
                (_, error) => Err(error.unwrap_or_else(|| "export failed".to_string())),
            },
        }
    })
    .await;

    let message = match build {
        Ok(Ok((file, len, permit))) => {
            let mut response = axum::response::Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::CACHE_CONTROL, "no-store")
                .header(header::VARY, "accept-encoding")
                .header(
                    header::CONTENT_DISPOSITION,
                    "attachment; filename=\"drive-data.json\"",
                );
            if enc.gzip {
                // With Content-Encoding set, the router's compression layer leaves the body alone.
                response = response.header(header::CONTENT_ENCODING, "gzip");
            } else {
                // A cut plain download can never pass for a complete one.
                response = response.header(header::CONTENT_LENGTH, len);
            }
            let body = send_export(&sender_status, file, enc.gzip, permit);
            match response.body(body) {
                Ok(response) => return response,
                Err(_) => "response build failed".to_string(),
            }
        }
        Ok(Err(e)) => e,
        Err(e) => format!("export task panic: {}", e),
    };
    export_error(StatusCode::INTERNAL_SERVER_ERROR, &message, enc).await
}

/// What a download's body and its sending task share.
struct StreamShared {
    /// Released when the body ends (sent in full, or dropped by a client that
    /// went away) or when the sender gives up on a stalled client.
    permit: Mutex<Option<StreamPermit>>,
    stalled: AtomicBool,
    released: tokio::sync::Notify,
}

impl StreamShared {
    fn release(&self) {
        self.permit.lock().unwrap_or_else(|e| e.into_inner()).take();
        self.released.notify_waiters();
    }

    fn is_released(&self) -> bool {
        self.permit.lock().unwrap_or_else(|e| e.into_inner()).is_none()
    }

    fn stall(&self, limit: std::time::Duration) {
        self.stalled.store(true, Ordering::SeqCst);
        self.release();
        tracing::warn!("drive-data download took nothing for {}s; dropped", limit.as_secs());
    }
}

/// The response body: the chunks the sender queued, then the end. Once the
/// sender gave up on a stalled client it yields an error at once, so a client
/// that resumes sees a failed download, never a short file.
struct ExportBody {
    rx: tokio::sync::mpsc::Receiver<std::io::Result<axum::body::Bytes>>,
    shared: Arc<StreamShared>,
    done: bool,
}

impl futures_util::Stream for ExportBody {
    type Item = std::io::Result<axum::body::Bytes>;

    fn poll_next(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<Option<Self::Item>> {
        use std::task::Poll;
        let stalled = || Some(Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "download stalled")));
        if self.done {
            return Poll::Ready(None);
        }
        if self.shared.stalled.load(Ordering::SeqCst) {
            self.done = true;
            self.shared.release();
            return Poll::Ready(stalled());
        }
        match self.rx.poll_recv(cx) {
            Poll::Ready(Some(chunk)) => Poll::Ready(Some(chunk)),
            Poll::Ready(None) => {
                self.done = true;
                self.shared.release();
                Poll::Ready(if self.shared.stalled.load(Ordering::SeqCst) { stalled() } else { None })
            }
            Poll::Pending => Poll::Pending,
        }
    }
}

impl Drop for ExportBody {
    fn drop(&mut self) {
        self.shared.release();
    }
}

/// The download body. A sending task owns the export's open file and feeds
/// the body through a small queue. New builds wait (the permit) until the
/// body has ended. When the client takes nothing for `stall_limit`, including
/// the last queued chunks, the sender gives up: the file is closed (its space
/// on disk is freed), the permit released, and the body ends in an error.
fn send_export(status: &Arc<ExportStatus>, file: std::fs::File, gzip: bool, permit: StreamPermit) -> axum::body::Body {
    use async_compression::{Level, tokio::bufread::GzipEncoder};
    use futures_util::StreamExt;
    use tokio_util::io::ReaderStream;
    const CHUNK: usize = 1 << 16;
    const QUEUE: usize = 4;
    type Chunks = std::pin::Pin<Box<dyn futures_util::Stream<Item = std::io::Result<axum::body::Bytes>> + Send>>;

    let stall_limit = status.stall_limit;
    let (tx, rx) = tokio::sync::mpsc::channel::<std::io::Result<axum::body::Bytes>>(QUEUE);
    let shared = Arc::new(StreamShared { permit: Mutex::new(Some(permit)), stalled: AtomicBool::new(false), released: tokio::sync::Notify::new() });
    let sender = shared.clone();
    // Counted until the task ends, so shutdown waits for its file reads too.
    let running = status.begin_sender();
    tokio::spawn(async move {
        let _running = running;
        let file = tokio::io::BufReader::with_capacity(CHUNK, tokio::fs::File::from_std(file));
        let mut chunks: Chunks = if gzip {
            Box::pin(ReaderStream::with_capacity(GzipEncoder::with_quality(file, Level::Fastest), CHUNK))
        } else {
            Box::pin(ReaderStream::with_capacity(file, CHUNK))
        };
        // A file read is never abandoned midway: it may still be running on a
        // blocking thread, holding the unlinked file, and this task (counted
        // in `senders`, which new builds wait for) ends only after it.
        while let Some(chunk) = chunks.next().await {
            let failed = chunk.is_err();
            match tokio::time::timeout(stall_limit, tx.reserve()).await {
                Ok(Ok(slot)) => slot.send(chunk),
                Ok(Err(_)) => return,
                Err(_) => return sender.stall(stall_limit),
            }
            if failed {
                break;
            }
        }
        // The file is read; close it now. The client still has to take the
        // queued tail, each chunk within the stall limit of the last.
        drop(chunks);
        loop {
            let free = tx.capacity();
            if free >= QUEUE {
                break;
            }
            match tokio::time::timeout(stall_limit, tx.reserve_many(free + 1)).await {
                // One more slot freed: the client took a chunk.
                Ok(Ok(_)) => {}
                Ok(Err(_)) => break,
                Err(_) => return sender.stall(stall_limit),
            }
        }
        // All queued; the body ends once it is polled again. A client stalled
        // on the last chunk would keep it from being polled: the same limit.
        drop(tx);
        let released = sender.released.notified();
        tokio::pin!(released);
        released.as_mut().enable();
        if !sender.is_released() && tokio::time::timeout(stall_limit, released).await.is_err() {
            sender.stall(stall_limit);
        }
    });
    axum::body::Body::from_stream(ExportBody { rx, shared, done: false })
}

/// Whether a drive-data download is being built, how far it is, and the
/// revision to order this reply against `drive_export` events.
pub async fn export_status(State(state): State<AppState>) -> axum::response::Response {
    use axum::response::IntoResponse;
    let body = Json(serde_json::to_value(state.drives.export.snapshot()).unwrap_or_default());
    // Always the live state: a cached reply would hold a finished bar up.
    ([(axum::http::header::CACHE_CONTROL, "no-store")], body).into_response()
}

/// Regenerates the archive-sync JSON using a read-only handle on the blocking pool.
pub async fn export_for_sync(
    State(state): State<AppState>,
    Query(q): Query<ProcessQuery>,
) -> (StatusCode, Json<serde_json::Value>) {
    if let Some(cycle) = &q.archive_cycle {
        if sentryusb_drives::archive_control::ArchiveControl::default().active_cycle().as_ref() != Some(cycle) {
            return crate::json_error(StatusCode::CONFLICT, "archive cycle has already ended");
        }
    }
    if sentryusb_drives::archive_control::ArchiveControl::default().cancelled() {
        return crate::json_error(StatusCode::CONFLICT, "archive cycle is being cancelled");
    }
    let Some(work) = sentryusb_drives::archive_control::ArchiveWorkGuard::try_begin() else {
        return crate::json_error(StatusCode::CONFLICT, "Update installation in progress");
    };
    let store = state.drives.store.clone();
    let export_result = tokio::task::spawn_blocking(move || {
        let _work = work;
        store.export_json_for_sync()
    }).await;
    match export_result {
        Ok(Ok(())) => {
            let bytes = std::fs::metadata(sentryusb_drives::db::DEFAULT_JSON_MIRROR_PATH)
                .map(|m| m.len())
                .unwrap_or(0);
            (
                StatusCode::OK,
                Json(serde_json::json!({ "status": "ok", "bytes": bytes })),
            )
        }
        Ok(Err(e)) => crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
        Err(e) => crate::json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("export task panic: {}", e),
        ),
    }
}

/// Streams an uploaded JSON file to disk, then imports it on the blocking pool.
pub async fn upload_data(
    State(state): State<AppState>,
    body: axum::body::Body,
) -> (StatusCode, Json<serde_json::Value>) {
    use axum::body::Body;
    use futures_util::StreamExt;
    use std::io::Write;

    let Some(work) = sentryusb_drives::archive_control::ArchiveWorkGuard::try_begin() else {
        return crate::json_error(StatusCode::CONFLICT, "Update installation in progress");
    };

    if state.drives.processor.is_running() {
        return crate::json_error(
            StatusCode::CONFLICT,
            "processing in progress — please wait until it finishes",
        );
    }
    if state.drives.importing.swap(true, Ordering::SeqCst) {
        return crate::json_error(
            StatusCode::CONFLICT,
            "drive data import already in progress",
        );
    }

    let tmp = "/tmp/drive-data-upload.json";

    let stream_result: Result<usize, (StatusCode, String)> = async {
        let file = std::fs::File::create(tmp)
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let mut file = std::io::BufWriter::new(file);
        let mut written: usize = 0;
        let mut stream = Body::into_data_stream(body);
        while let Some(chunk) = stream.next().await {
            let chunk = chunk
                .map_err(|e| (StatusCode::BAD_REQUEST, format!("read body: {}", e)))?;
            written += chunk.len();
            file.write_all(&chunk)
                .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        }
        file.flush()
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        Ok(written)
    }
    .await;

    let bytes_written = match stream_result {
        Ok(n) => n,
        Err((status, msg)) => {
            tracing::warn!(
                "upload_data: body stream failed status={} msg={} tmp={}",
                status.as_u16(),
                msg,
                tmp
            );
            state.drives.importing.store(false, Ordering::SeqCst);
            return crate::json_error(status, &msg);
        }
    };
    tracing::info!(
        "upload_data: received {} byte(s) at {}",
        bytes_written,
        tmp
    );

    // Broadcast starting, periodic progress, and completion/error phases.
    let hub = state.hub.clone();
    hub.broadcast("drive_import", serde_json::json!({"phase": "starting"}));

    let store = state.drives.store.clone();
    let importing = state.drives.importing.clone();
    let hub_task = hub.clone();
    let result = tokio::task::spawn_blocking(move || {
        let _work = work;
        let hub_cb = hub_task.clone();
        let res = store.import_json_file_with_progress(tmp, move |routes| {
            hub_cb.broadcast(
                "drive_import",
                serde_json::json!({"phase": "progress", "routes": routes}),
            );
        });
        importing.store(false, Ordering::SeqCst);
        res
    })
    .await;

    // Cleanup is best-effort because the importer may already have removed it.
    let _ = std::fs::remove_file(tmp);

    match result {
        Ok(Ok(stats)) => {
            tracing::info!(
                "upload_data: import success routes={} processed_files={} drive_tags={}",
                stats.routes,
                stats.processed_files,
                stats.drive_tags
            );
            hub.broadcast(
                "drive_import",
                serde_json::json!({
                    "phase": "complete",
                    "routes": stats.routes,
                    "processedFiles": stats.processed_files,
                    "driveTags": stats.drive_tags,
                }),
            );
            (
                StatusCode::OK,
                Json(serde_json::json!({
                    "imported": stats.routes,
                    "routes": stats.routes,
                    "processedFiles": stats.processed_files,
                    "driveTags": stats.drive_tags,
                })),
            )
        }
        Ok(Err(e)) => {
            tracing::warn!("upload_data: import failed: {}", e);
            hub.broadcast(
                "drive_import",
                serde_json::json!({"phase": "error", "error": e.to_string()}),
            );
            crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string())
        }
        Err(e) => {
            tracing::warn!("upload_data: import task panicked: {}", e);
            hub.broadcast(
                "drive_import",
                serde_json::json!({"phase": "error", "error": e.to_string()}),
            );
            crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string())
        }
    }
}

/// Returns the last 20 persisted import diagnostics records.
pub async fn import_history(
    State(state): State<AppState>,
) -> (StatusCode, Json<serde_json::Value>) {
    let store = state.drives.store.clone();
    match tokio::task::spawn_blocking(move || store.import_history())
        .await
        .unwrap_or_else(|e| Err(anyhow::anyhow!("import-history task: {}", e)))
    {
        Ok(history) => (
            StatusCode::OK,
            Json(serde_json::json!({ "history": history })),
        ),
        Err(e) => {
            tracing::warn!("import_history: failed to read meta: {}", e);
            crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string())
        }
    }
}

/// DELETE /api/drives/data — wipe all drive data (routes, processed_files, tags).
pub async fn delete_all_drives(
    State(state): State<AppState>,
) -> (StatusCode, Json<serde_json::Value>) {
    if state.drives.processor.is_running() {
        return crate::json_error(
            StatusCode::CONFLICT,
            "processing in progress — please wait until it finishes",
        );
    }
    if state.drives.importing.load(Ordering::SeqCst) {
        return crate::json_error(
            StatusCode::CONFLICT,
            "drive data import in progress — please wait until it finishes",
        );
    }
    if is_archiving() {
        return crate::json_error(
            StatusCode::CONFLICT,
            "archive is currently running — please wait until it finishes",
        );
    }
    match state.drives.store.clear_all_drives() {
        Ok(()) => (
            StatusCode::OK,
            Json(serde_json::json!({"deleted": true})),
        ),
        Err(e) => crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    }
}

#[derive(Deserialize)]
pub struct BulkDeleteRequest {
    pub ids: Vec<String>,
}

/// Deletes drives resolved from numeric or start-time IDs in one transaction.
/// Processing and import block deletion; archive copying does not write this DB.
pub async fn bulk_delete_drives(
    State(state): State<AppState>,
    Json(body): Json<BulkDeleteRequest>,
) -> (StatusCode, Json<serde_json::Value>) {
    if state.drives.processor.is_running() {
        return crate::json_error(
            StatusCode::CONFLICT,
            "processing in progress — please wait until it finishes",
        );
    }
    if state.drives.importing.load(Ordering::SeqCst) {
        return crate::json_error(
            StatusCode::CONFLICT,
            "drive data import in progress — please wait until it finishes",
        );
    }
    if body.ids.is_empty() {
        return (
            StatusCode::OK,
            Json(serde_json::json!({"deleted": 0, "drives": 0})),
        );
    }

    // Keep grouping and the delete transaction off the async reactor.
    let store = state.drives.store.clone();
    tokio::task::spawn_blocking(move || bulk_delete_drives_blocking(store, body.ids))
        .await
        .unwrap_or_else(|_| {
            crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, "bulk delete task failed")
        })
}

fn bulk_delete_drives_blocking(
    store: std::sync::Arc<sentryusb_drives::DriveStore>,
    ids: Vec<String>,
) -> (StatusCode, Json<serde_json::Value>) {
    // Resolve all IDs against one cached grouping; only legacy
    // second-precision ids need the full summary pass.
    let (files, drive_keys, not_found): (Vec<String>, Vec<String>, Vec<String>) = match (|| {
        use sentryusb_drives::grouper::IndexedId;
        let (_, index) = store.drive_index()?;
        let mut files = std::collections::HashSet::new();
        let mut keys = std::collections::HashSet::new();
        let mut missing = Vec::new();
        let mut legacy = Vec::new();
        for id in &ids {
            match index.resolve(id) {
                IndexedId::Found(i) => {
                    files.extend(index.files(i).unwrap_or_default());
                    keys.extend(index.start_key(i).map(str::to_string));
                }
                IndexedId::Missing => missing.push(id.clone()),
                IndexedId::NeedsLegacy => legacy.push(id.clone()),
            }
        }
        if !legacy.is_empty() {
            store.with_route_summaries(|summaries| {
                for id in &legacy {
                    let resolved = grouper::find_drive_files(summaries, id);
                    let key = grouper::find_drive_start_time(summaries, id);
                    match (resolved, key) {
                        (Some((_, fs)), Some(k)) => {
                            files.extend(fs);
                            keys.insert(k);
                        }
                        _ => missing.push(id.clone()),
                    }
                }
            })?;
        }
        anyhow::Ok((files.into_iter().collect(), keys.into_iter().collect(), missing))
    })() {
        Ok(v) => v,
        Err(e) => return crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };

    if !not_found.is_empty() && files.is_empty() {
        return crate::json_error(
            StatusCode::NOT_FOUND,
            &format!("no matching drives for ids: {}", not_found.join(", ")),
        );
    }

    match store.delete_routes_by_files(&files, &drive_keys) {
        Ok(deleted_routes) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "deleted": deleted_routes,
                "drives": ids.len() - not_found.len(),
                "not_found": not_found,
            })),
        ),
        Err(e) => crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    }
}

/// Sets tags after resolving numeric or start-time IDs to the canonical start time.
pub async fn set_drive_tags(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<SetTagsRequest>,
) -> (StatusCode, Json<serde_json::Value>) {
    // ID resolution groups all summaries, so keep it off the reactor.
    let store = state.drives.store.clone();
    let response=tokio::task::spawn_blocking(move || set_drive_tags_blocking(store, id, body.tags, body.add))
        .await
        .unwrap_or_else(|_| {
            crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, "set tags task failed")
        });
    if response.0.is_success() {state.cloud.uploader.nudge();}
    response
}

fn set_drive_tags_blocking(
    store: std::sync::Arc<sentryusb_drives::DriveStore>,
    id: String,
    tags: Vec<String>,
    add: bool,
) -> (StatusCode, Json<serde_json::Value>) {
    let key = match store.find_drive_start_time_cached(&id) {
        Ok(Some(k)) => k,
        Ok(None) => {
            return crate::json_error(
                StatusCode::NOT_FOUND,
                &format!("drive not found for id='{}'", id),
            )
        }
        Err(e) => return crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };

    match if add { store.add_drive_tags(&key, &tags) } else { store.set_drive_tags(&key, &tags) } {
        Ok(()) => crate::json_ok(),
        Err(e) => crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    }
}

#[derive(Deserialize)]
pub struct SetTagsRequest {
    pub tags: Vec<String>,
    #[serde(default)]
    pub add: bool,
}

/// Returns interior/exterior temperatures within a drive's clip window.
/// Null values are omitted so clients preserve gaps rather than plotting zero.
pub async fn temperature_series(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> (StatusCode, Json<serde_json::Value>) {
    // File lookup, window derivation, and query share the connection mutex.
    let store = state.drives.store.clone();
    let id_err = id.clone();
    let result =
        tokio::task::spawn_blocking(move || -> anyhow::Result<Option<serde_json::Value>> {
            let files = match store.find_drive_files_cached(&id)? {
                Some((_idx, f)) => f,
                None => return Ok(None),
            };

            // Ignore files without clock timestamps when deriving the telemetry window.
            let mut start_ts: Option<i64> = None;
            let mut end_ts: Option<i64> = None;
            for f in &files {
                if let Some((s, e)) = aggregate_telemetry::window_for_route_file(f) {
                    start_ts = Some(start_ts.map_or(s, |cur| cur.min(s)));
                    end_ts = Some(end_ts.map_or(e, |cur| cur.max(e)));
                }
            }
            let (start_ts, end_ts) = match (start_ts, end_ts) {
                (Some(s), Some(e)) => (s, e),
                _ => return Ok(Some(serde_json::json!({ "points": [] }))),
            };

            let points = store.with_read_conn(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT ts, interior_temp_c, exterior_temp_c \
                     FROM telemetry_samples \
                     WHERE ts BETWEEN ?1 AND ?2 \
                       AND (interior_temp_c IS NOT NULL OR exterior_temp_c IS NOT NULL) \
                     ORDER BY ts ASC",
                )?;
                let rows = stmt.query_map(
                    rusqlite::params![start_ts, end_ts],
                    |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, Option<f64>>(1)?,
                            r.get::<_, Option<f64>>(2)?,
                        ))
                    },
                )?;
                let mut out: Vec<serde_json::Value> = Vec::new();
                for row in rows {
                    let (ts, interior, exterior) = row?;
                    let mut obj = serde_json::Map::new();
                    // Client timestamps use milliseconds.
                    obj.insert("ts".to_string(), serde_json::json!(ts * 1000));
                    if let Some(v) = interior {
                        obj.insert("interiorC".to_string(), serde_json::json!(v));
                    }
                    if let Some(v) = exterior {
                        obj.insert("exteriorC".to_string(), serde_json::json!(v));
                    }
                    out.push(serde_json::Value::Object(obj));
                }
                Ok::<_, anyhow::Error>(out)
            })?;
            Ok(Some(serde_json::json!({ "points": points })))
        })
        .await;

    match result {
        Ok(Ok(Some(v))) => (StatusCode::OK, Json(v)),
        Ok(Ok(None)) => crate::json_error(
            StatusCode::NOT_FOUND,
            &format!("drive not found for id='{}'", id_err),
        ),
        Ok(Err(e)) => crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
        Err(e) => {
            crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &format!("series task: {}", e))
        }
    }
}

/// Returns battery samples within a drive's clip window, omitting null values.
pub async fn battery_series(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> (StatusCode, Json<serde_json::Value>) {
    // File lookup, window derivation, and query share the connection mutex.
    let store = state.drives.store.clone();
    let id_err = id.clone();
    let result =
        tokio::task::spawn_blocking(move || -> anyhow::Result<Option<serde_json::Value>> {
            let files = match store.find_drive_files_cached(&id)? {
                Some((_idx, f)) => f,
                None => return Ok(None),
            };

            // Match the temperature-series clip window.
            let mut start_ts: Option<i64> = None;
            let mut end_ts: Option<i64> = None;
            for f in &files {
                if let Some((s, e)) = aggregate_telemetry::window_for_route_file(f) {
                    start_ts = Some(start_ts.map_or(s, |cur| cur.min(s)));
                    end_ts = Some(end_ts.map_or(e, |cur| cur.max(e)));
                }
            }
            let (start_ts, end_ts) = match (start_ts, end_ts) {
                (Some(s), Some(e)) => (s, e),
                _ => return Ok(Some(serde_json::json!({ "points": [] }))),
            };

            let points = store.with_read_conn(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT ts, battery_pct \
                     FROM telemetry_samples \
                     WHERE ts BETWEEN ?1 AND ?2 \
                       AND battery_pct IS NOT NULL \
                     ORDER BY ts ASC",
                )?;
                let rows = stmt.query_map(
                    rusqlite::params![start_ts, end_ts],
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<f64>>(1)?)),
                )?;
                let mut out: Vec<serde_json::Value> = Vec::new();
                for row in rows {
                    let (ts, battery) = row?;
                    let mut obj = serde_json::Map::new();
                    obj.insert("ts".to_string(), serde_json::json!(ts * 1000));
                    if let Some(v) = battery {
                        obj.insert("batteryPct".to_string(), serde_json::json!(v));
                    }
                    out.push(serde_json::Value::Object(obj));
                }
                Ok::<_, anyhow::Error>(out)
            })?;
            Ok(Some(serde_json::json!({ "points": points })))
        })
        .await;

    match result {
        Ok(Ok(Some(v))) => (StatusCode::OK, Json(v)),
        Ok(Ok(None)) => crate::json_error(
            StatusCode::NOT_FOUND,
            &format!("drive not found for id='{}'", id_err),
        ),
        Ok(Err(e)) => crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
        Err(e) => {
            crate::json_error(StatusCode::INTERNAL_SERVER_ERROR, &format!("series task: {}", e))
        }
    }
}

#[derive(Deserialize, Default)]
pub struct TireHistoryQuery {
    /// Window size in days, clamped to 1–365 and defaulting to 30.
    #[serde(default)]
    pub days: Option<u32>,
}

/// Returns cached per-tire pressure history for the requested 1–365 day window.
/// Cached JSON is shared by `Arc` to avoid cloning large result sets.
static TIRE_HISTORY_CACHE: crate::ttl_cache::StaleWhileRevalidate<u32, std::sync::Arc<String>> =
    crate::ttl_cache::StaleWhileRevalidate::new(std::time::Duration::from_secs(60));

/// Even-stride cap for slowly varying pressure history.
const TIRE_HISTORY_MAX_POINTS: usize = 2_000;

pub async fn tire_history(
    State(state): State<AppState>,
    Query(q): Query<TireHistoryQuery>,
) -> axum::response::Response {
    use axum::response::IntoResponse;

    let days = q.days.unwrap_or(30).clamp(1, 365);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let cutoff = now - (days as i64) * 86_400;

    let store = state.drives.store.clone();
    let body = TIRE_HISTORY_CACHE
        .get(days, move || {
            // Build JSON once; cache hits clone only the `Arc`.
            #[allow(clippy::type_complexity)] // row tuple mirrors the SELECT columns
            let rows: Vec<(i64, Option<f32>, Option<f32>, Option<f32>, Option<f32>)> = store
                .with_read_conn(|conn| {
                    let mut stmt = conn.prepare(
                        "SELECT ts, tire_fl_psi, tire_fr_psi, tire_rl_psi, tire_rr_psi \
                         FROM telemetry_samples \
                         WHERE ts >= ?1 \
                           AND (tire_fl_psi IS NOT NULL OR tire_fr_psi IS NOT NULL \
                                OR tire_rl_psi IS NOT NULL OR tire_rr_psi IS NOT NULL) \
                         ORDER BY ts ASC",
                    )?;
                    let mapped = stmt.query_map(rusqlite::params![cutoff], |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, Option<f32>>(1)?,
                            r.get::<_, Option<f32>>(2)?,
                            r.get::<_, Option<f32>>(3)?,
                            r.get::<_, Option<f32>>(4)?,
                        ))
                    })?;
                    let mut out = Vec::new();
                    for row in mapped {
                        out.push(row?);
                    }
                    Ok::<_, anyhow::Error>(out)
                })
                // Preserve stale cache data when refresh fails.
                .ok()?;

            let stride = (rows.len() / TIRE_HISTORY_MAX_POINTS).max(1);
            let mut points = Vec::with_capacity(rows.len().min(TIRE_HISTORY_MAX_POINTS) + 1);
            for (i, (ts, fl, fr, rl, rr)) in rows.iter().enumerate() {
                // Always retain the newest sample.
                if i % stride != 0 && i + 1 != rows.len() {
                    continue;
                }
                let mut obj = serde_json::Map::new();
                obj.insert("ts".to_string(), serde_json::json!(ts * 1000));
                for (name, v) in [("fl", fl), ("fr", fr), ("rl", rl), ("rr", rr)] {
                    if let Some(v) = v {
                        obj.insert(name.to_string(), serde_json::json!(v));
                    }
                }
                points.push(serde_json::Value::Object(obj));
            }

            let doc = serde_json::json!({ "points": points, "days": days });
            Some(std::sync::Arc::new(doc.to_string()))
        })
        .await;

    match body {
        Some(json) => (
            StatusCode::OK,
            [(axum::http::header::CONTENT_TYPE, "application/json")],
            json.as_str().to_owned(),
        )
            .into_response(),
        None => crate::json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "tire-history query failed",
        )
        .into_response(),
    }
}

#[cfg(test)]
mod history_tests {
    use super::*;

    #[test]
    fn paged_list_keeps_full_filter_totals_and_inclusive_ui_boundaries() {
        let store=DriveStore::open_memory().unwrap();
        let points=vec![[37.0,-122.0],[37.01,-122.01]];
        for day in ["2026-09-26","2026-09-27"] {
            for hour in ["09","12"] {
                store.add_route(&format!("{day}_{hour}-00-00-front.mp4"),day,&points,&[4,4],&[0,0],&[15.0,16.0],&[0.0,0.0],0,2,&[],&[]).unwrap();
            }
        }
        let json=store.get_cached_drives_json().unwrap();
        let query=DriveListQuery { limit:Some(1),page:Some(1),from:Some("2026-09-27T00:00:00".into()),to:Some("2026-09-28T00:00:00".into()),..Default::default() };
        let first=drive_list_page(&json,&query).unwrap();
        assert_eq!(first["total"],2);
        assert_eq!(first["stats"]["count"],2);
        assert_eq!(first["drives"].as_array().unwrap().len(),1);
        assert!(first["drives"][0]["startTime"].as_str().unwrap().contains("T12:"));
        let second=drive_list_page(&json,&DriveListQuery { page:Some(2),..query }).unwrap();
        assert_eq!(first["stats"],second["stats"]);
        assert_eq!(first["revision"],second["revision"]);
        assert!(second["drives"][0]["startTime"].as_str().unwrap().contains("T09:"));
    }
}

#[cfg(test)]
mod clip_ids_tests {
    use super::*;
    use axum::http::{header, HeaderValue};

    async fn respond(if_none_match: Option<&str>) -> (StatusCode, Option<String>, String) {
        let header_value = if_none_match.map(|v| HeaderValue::from_str(v).unwrap());
        let response = clip_ids_response(
            "\"clip-ids-db-7\"",
            std::sync::Arc::new(r#"{"2025-01-15T12:30:45.000":["a","b"]}"#.to_string()),
            header_value.as_ref(),
        );
        let status = response.status();
        let etag = response.headers().get(header::ETAG).map(|v| v.to_str().unwrap().to_string());
        let body = axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap();
        (status, etag, String::from_utf8(body.to_vec()).unwrap())
    }

    #[tokio::test]
    async fn clip_ids_revalidate_with_their_etag() {
        let (status, etag, body) = respond(None).await;
        assert_eq!((status, etag.as_deref()), (StatusCode::OK, Some("\"clip-ids-db-7\"")));
        assert_eq!(body, r#"{"2025-01-15T12:30:45.000":["a","b"]}"#);

        for current in ["\"clip-ids-db-7\"", "\"old\", \"clip-ids-db-7\"", "*"] {
            let (status, etag, body) = respond(Some(current)).await;
            assert_eq!(status, StatusCode::NOT_MODIFIED, "{current}");
            assert_eq!(etag.as_deref(), Some("\"clip-ids-db-7\""));
            assert!(body.is_empty());
        }
        assert_eq!(respond(Some("\"clip-ids-db-6\"")).await.0, StatusCode::OK);
    }
}

#[cfg(test)]
mod export_temp_tests {
    use super::*;

    #[test]
    fn export_paths_are_unique_per_request() {
        let a = export_temp_path();
        let b = export_temp_path();
        assert_ne!(a, b);
        assert!(std::path::Path::new(&a).file_name().unwrap().to_string_lossy().starts_with(EXPORT_PREFIX));
    }

    #[test]
    fn leftover_cleanup_removes_exports_and_partials_only() {
        let dir = tempfile::tempdir().unwrap();
        let done = dir.path().join(format!("{}1-1-0.json", EXPORT_PREFIX));
        let partial = dir.path().join(format!("{}1-1-1.json.tmp", EXPORT_PREFIX));
        let other = dir.path().join("cam_disk.bin");
        for p in [&done, &partial, &other] {
            std::fs::write(p, b"x").unwrap();
        }
        remove_leftover_exports_in(dir.path());
        assert!(!done.exists());
        assert!(!partial.exists());
        assert!(other.exists(), "unrelated files must survive");
    }

    fn claimed(hub: &sentryusb_ws::Hub) -> (Arc<ExportStatus>, Arc<AtomicBool>) {
        let status = Arc::new(ExportStatus::default());
        let cancel = status.claim(hub, None).ok().unwrap();
        (status, cancel)
    }

    const PLAIN: ExportEncoding = ExportEncoding { gzip: false, identity_refused: false };

    fn store_with_routes(dir: &std::path::Path, n: usize) -> Arc<DriveStore> {
        let store = Arc::new(DriveStore::open_isolated(dir.join("drive-data.db").to_str().unwrap()).unwrap());
        for i in 0..n {
            store.add_route(&format!("RecentClips/2026-10-30_{:06}-front.mp4", i), "2026-10-30", &[[1.0, 2.0]], &[1], &[0], &[3.0], &[0.0], 0, 1, &[], &[]).unwrap();
        }
        store
    }

    fn export_path(dir: &std::path::Path, n: u32) -> String {
        dir.join(format!("{}1-1-{n}.json", EXPORT_PREFIX)).to_string_lossy().into_owned()
    }

    fn leftovers(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
        std::fs::read_dir(dir).unwrap().flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(EXPORT_PREFIX))
            .map(|e| e.path()).collect()
    }

    /// drive_export messages until the phase `last` (or 10 s).
    async fn events(rx: &mut tokio::sync::broadcast::Receiver<Vec<u8>>, last: &str) -> Vec<serde_json::Value> {
        let mut out = Vec::new();
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
        while let Ok(Ok(bytes)) = tokio::time::timeout_at(deadline, rx.recv()).await {
            let msg: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            if msg["type"] != "drive_export" {
                continue;
            }
            let done = msg["data"]["phase"] == last;
            out.push(msg["data"].clone());
            if done {
                break;
            }
        }
        out
    }

    fn phases(events: &[serde_json::Value]) -> Vec<&str> {
        events.iter().map(|e| e["phase"].as_str().unwrap_or_default()).collect()
    }

    fn revs_increase(events: &[serde_json::Value]) -> bool {
        events.windows(2).all(|w| w[0]["rev"].as_u64() < w[1]["rev"].as_u64())
    }

    #[tokio::test]
    async fn download_streams_the_export_and_leaves_no_file() {
        let dir = tempfile::tempdir().unwrap();
        let store = store_with_routes(dir.path(), 1);
        let tmp = export_path(dir.path(), 1);
        let hub = sentryusb_ws::Hub::new();
        let mut rx = hub.subscribe();
        let (status, cancel) = claimed(&hub);

        let response = export_download(store, hub, status.clone(), cancel, tmp.clone(), PLAIN, None).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert!(response.headers().get(axum::http::header::CONTENT_ENCODING).is_none());
        assert!(!std::path::Path::new(&tmp).exists(), "the name is gone before the body is read");
        let body = axum::body::to_bytes(response.into_body(), 64 << 20).await.unwrap();
        let json: serde_json::Value = serde_json::from_slice(&body).expect("valid JSON");
        assert!(json.to_string().contains("2026-10-30_000000-front.mp4"));
        assert!(leftovers(dir.path()).is_empty());

        let seen = events(&mut rx, "complete").await;
        assert_eq!(phases(&seen), ["starting", "progress", "complete"]);
        assert!(revs_increase(&seen));
        assert_eq!(seen[1]["routesDone"], true);
        let now = status.snapshot();
        assert!(!now.running);
        assert_eq!(serde_json::json!(now.rev), seen[2]["rev"], "status is as new as the last event");
    }

    #[tokio::test]
    async fn downloads_still_sending_hold_back_new_builds() {
        let dir = tempfile::tempdir().unwrap();
        let store = store_with_routes(dir.path(), 1);
        let hub = sentryusb_ws::Hub::new();
        let status = Arc::new(ExportStatus::default());
        let mut held = Vec::new();
        for i in 0..1 {
            let cancel = status.claim(&hub, None).ok().unwrap();
            let response = export_download(store.clone(), hub.clone(), status.clone(), cancel, export_path(dir.path(), i as u32), PLAIN, None).await;
            assert_eq!(response.status(), StatusCode::OK);
            held.push(response);
        }
        assert!(!status.snapshot().running);
        assert!(matches!(status.claim(&hub, Some("next".into())), Err(ClaimRefused::Busy)), "a download still sending");
        assert!(matches!(status.availability(), Err(ClaimRefused::Busy)));
        assert_eq!(status.snapshot().outcomes.last().map(|o| (o.phase, o.attempt.as_deref())), Some(("refused", Some("next"))));

        // A body read to the end frees the place.
        let body = axum::body::to_bytes(held.pop().unwrap().into_body(), 64 << 20).await.unwrap();
        serde_json::from_slice::<serde_json::Value>(&body).expect("valid JSON");
        // Once its sending task has ended too.
        wait_free(&status).await;

        // So does one dropped unread (the client went away).
        let cancel = status.claim(&hub, None).ok().unwrap();
        let response = export_download(store.clone(), hub.clone(), status.clone(), cancel, export_path(dir.path(), 9), PLAIN, None).await;
        assert!(matches!(status.availability(), Err(ClaimRefused::Busy)));
        drop(response);
        // The sending task sees the client gone at its next chunk.
        for _ in 0..100 {
            if status.availability().is_ok() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(status.state().streaming, 0);
        assert!(status.availability().is_ok());
    }

    #[test]
    fn the_build_slot_has_one_owner_and_closes_for_shutdown() {
        let hub = sentryusb_ws::Hub::new();
        let status = Arc::new(ExportStatus::default());
        let start = Arc::new(std::sync::Barrier::new(8));
        let winners: usize = (0..8)
            .map(|_| {
                let (status, hub, start) = (status.clone(), hub.clone(), start.clone());
                std::thread::spawn(move || {
                    start.wait();
                    status.claim(&hub, None).is_ok()
                })
            })
            .collect::<Vec<_>>()
            .into_iter()
            .map(|t| t.join().unwrap() as usize)
            .sum();
        assert_eq!(winners, 1, "exactly one of eight simultaneous claims wins");

        status.progress(&hub, 5, 9, false);
        status.finish(&hub, BuildOutcome::Complete(1));
        let cancel = status.claim(&hub, None).ok().expect("free again after the build ends");
        let view = status.snapshot();
        assert!((view.running, view.routes, view.total, view.routes_done) == (true, 0, 0, false), "a new build starts from zero");

        status.begin_shutdown();
        assert!(cancel.load(Ordering::SeqCst), "shutdown stops the running build");
        status.finish(&hub, BuildOutcome::Cancelled);
        assert!(matches!(status.claim(&hub, None), Err(ClaimRefused::Stopping)), "no new build once shutdown started");
    }

    #[tokio::test]
    async fn a_refused_attempt_is_announced_and_the_running_build_is_untouched() {
        let hub = sentryusb_ws::Hub::new();
        let mut rx = hub.subscribe();
        let status = Arc::new(ExportStatus::default());
        status.claim(&hub, Some("first".into())).ok().unwrap();
        assert!(matches!(status.claim(&hub, Some("second".into())), Err(ClaimRefused::Busy)));
        let seen = events(&mut rx, "refused").await;
        assert_eq!(phases(&seen), ["starting", "refused"]);
        assert_eq!(seen[0]["attempt"], "first");
        assert_eq!(seen[1]["attempt"], "second");
        assert!(revs_increase(&seen), "a refusal is stamped like any change");
        let view = status.snapshot();
        assert_eq!(view.attempt.as_deref(), Some("first"), "the running build keeps its own id");
        assert_eq!(serde_json::json!(view.rev), seen[1]["rev"]);
        let json = serde_json::to_value(&view).unwrap();
        assert_eq!(json["outcomes"], serde_json::json!([{"phase": "refused", "attempt": "second"}]), "a page that missed the event can still see it");

        for i in 0..OUTCOMES_KEPT + 2 {
            let _ = status.claim(&hub, Some(format!("r{i}")));
        }
        assert_eq!(status.snapshot().outcomes.len(), OUTCOMES_KEPT, "only the newest are kept");

        status.begin_shutdown();
        status.finish(&hub, BuildOutcome::Cancelled);
        let before = status.snapshot();
        assert!(matches!(status.claim(&hub, Some("late".into())), Err(ClaimRefused::Stopping)));
        let after = status.snapshot();
        assert_eq!((after.outcomes, after.rev), (before.outcomes, before.rev), "no refusal notice during shutdown");
    }

    #[test]
    fn only_short_plain_attempt_ids_are_kept() {
        assert_eq!(clean_attempt(Some("a1-B_2".into())).as_deref(), Some("a1-B_2"));
        assert_eq!(clean_attempt(Some(String::new())), None);
        assert_eq!(clean_attempt(Some("x".repeat(65))), None);
        assert_eq!(clean_attempt(Some("<script>".into())), None);
        assert_eq!(clean_attempt(None), None);
    }

    /// Starts a build of `n` routes that waits at its first progress tick until
    /// the returned sender is used or dropped (bounded on both sides).
    async fn paused_build(dir: &std::path::Path, n: usize) -> (
        tokio::task::JoinHandle<axum::response::Response>,
        Arc<ExportStatus>,
        std::sync::mpsc::Sender<()>,
        tokio::sync::broadcast::Receiver<Vec<u8>>,
    ) {
        let store = store_with_routes(dir, n);
        let hub = sentryusb_ws::Hub::new();
        let rx = hub.subscribe();
        let (status, cancel) = claimed(&hub);
        let (arrived, arrival) = std::sync::mpsc::sync_channel(1);
        *status.pause_at_first_progress.lock().unwrap() = Some(arrived);
        let request = tokio::spawn(export_download(store, hub, status.clone(), cancel, export_path(dir, 3), PLAIN, None));
        let resume = tokio::task::spawn_blocking(move || arrival.recv_timeout(std::time::Duration::from_secs(10)))
            .await
            .unwrap()
            .expect("the build reached its first progress tick");
        (request, status, resume, rx)
    }

    #[tokio::test]
    async fn a_dropped_download_stops_its_build_and_frees_the_slot() {
        let dir = tempfile::tempdir().unwrap();
        let interval = sentryusb_drives::json_compat::PROGRESS_INTERVAL;
        let n = 3 * interval as usize;
        let (request, status, resume, mut rx) = paused_build(dir.path(), n).await;
        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
        drop(resume); // let the build go on

        let seen = events(&mut rx, "cancelled").await;
        assert_eq!(phases(&seen), ["starting", "progress", "cancelled"]);
        let now = status.snapshot();
        assert!(!now.running, "free by the time the event is seen");
        assert_eq!((now.routes, now.total), (interval, n as u64), "no progress after the cancel");
        assert!(leftovers(dir.path()).is_empty());
    }

    #[tokio::test]
    async fn shutdown_stops_a_running_build_and_refuses_new_ones() {
        let dir = tempfile::tempdir().unwrap();
        let n = 3 * sentryusb_drives::json_compat::PROGRESS_INTERVAL as usize;
        let (request, status, resume, mut rx) = paused_build(dir.path(), n).await;
        status.begin_shutdown();
        resume.send(()).unwrap();

        let response = request.await.unwrap();
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(phases(&events(&mut rx, "cancelled").await), ["starting", "progress", "cancelled"]);
        assert!(!status.snapshot().running);
        assert!(matches!(status.claim(&sentryusb_ws::Hub::new(), None), Err(ClaimRefused::Stopping)));
        assert!(leftovers(dir.path()).is_empty());
    }

    #[tokio::test]
    async fn a_build_that_ends_without_a_final_event_reports_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let path = export_path(dir.path(), 6);
        std::fs::write(&path, b"x").unwrap();
        std::fs::write(format!("{path}.tmp"), b"x").unwrap();
        let hub = sentryusb_ws::Hub::new();
        let (status, _cancel) = claimed(&hub);
        let mut rx = hub.subscribe();

        // What a task that never ran (or an unwinding panic) leaves behind.
        drop(BuildEnd { status: status.clone(), hub, path, finished: false, _work: None });
        assert_eq!(phases(&events(&mut rx, "error").await), ["error"]);
        assert!(!status.snapshot().running);
        assert!(leftovers(dir.path()).is_empty());
    }

    #[tokio::test]
    async fn failed_export_returns_500() {
        let dir = tempfile::tempdir().unwrap();
        let store = store_with_routes(dir.path(), 0);
        // A regular file where the export directory should be makes the export fail.
        let blocker = dir.path().join("not-a-dir");
        std::fs::write(&blocker, b"x").unwrap();
        let tmp = blocker.join(format!("{}1-1-2.json", EXPORT_PREFIX)).to_string_lossy().into_owned();

        let hub = sentryusb_ws::Hub::new();
        let mut rx = hub.subscribe();
        let (status, cancel) = claimed(&hub);
        let response = export_download(store, hub, status.clone(), cancel, tmp, PLAIN, None).await;
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(!status.snapshot().running);
        assert_eq!(phases(&events(&mut rx, "error").await), ["starting", "error"]);
    }

    #[tokio::test]
    async fn head_answers_like_get_without_building() {
        let hub = sentryusb_ws::Hub::new();
        let status = ExportStatus::default();
        let gzip = Some(ExportEncoding { gzip: true, identity_refused: false });
        let plain = Some(PLAIN);

        let idle = download_head_for(&status, plain, false).await;
        assert_eq!(idle.status(), StatusCode::OK);
        assert!(idle.headers().get(axum::http::header::CONTENT_ENCODING).is_none());
        assert!(idle.headers().contains_key(axum::http::header::CONTENT_DISPOSITION));
        assert_eq!(idle.headers()[axum::http::header::CACHE_CONTROL], "no-store");
        assert!(axum::body::to_bytes(idle.into_body(), 1024).await.unwrap().is_empty());
        assert_eq!(download_head_for(&status, gzip, false).await.headers()[axum::http::header::CONTENT_ENCODING], "gzip");
        assert!(!status.snapshot().running, "HEAD claims nothing");
        assert_eq!(download_head_for(&status, plain, true).await.status(), StatusCode::SERVICE_UNAVAILABLE, "an update is being installed");
        assert_eq!(download_head_for(&status, None, false).await.status(), StatusCode::NOT_ACCEPTABLE);

        status.claim(&hub, None).ok().unwrap();
        assert_eq!(download_head_for(&status, gzip, false).await.status(), StatusCode::CONFLICT);
        status.begin_shutdown();
        assert_eq!(download_head_for(&status, plain, false).await.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn status_keeps_how_the_last_build_ended() {
        let hub = sentryusb_ws::Hub::new();
        let status = ExportStatus::default();
        status.claim(&hub, Some("mine".into())).ok().unwrap();
        status.finish(&hub, BuildOutcome::Failed("disk full".into()));
        let view = status.snapshot();
        assert_eq!((view.last_phase, view.last_error.as_deref(), view.last_attempt.as_deref()), (Some("error"), Some("disk full"), Some("mine")));
        let json = serde_json::to_value(&view).unwrap();
        assert_eq!(json["lastPhase"], "error");
        assert_eq!(json["lastError"], "disk full");

        assert_eq!(json["outcomes"], serde_json::json!([{"phase": "error", "error": "disk full", "attempt": "mine"}]));

        // Later builds do not hide that result, or a refusal, from a page that missed them.
        status.claim(&hub, None).ok().unwrap();
        let _ = status.claim(&hub, Some("turned-away".into()));
        status.finish(&hub, BuildOutcome::Complete(1));
        status.claim(&hub, Some("next".into())).ok().unwrap();
        let view = status.snapshot();
        assert_eq!(
            view.outcomes.iter().map(|o| (o.phase, o.attempt.as_deref())).collect::<Vec<_>>(),
            [("error", Some("mine")), ("refused", Some("turned-away"))],
            "builds without an id are not listed",
        );
        assert_eq!((view.routes, view.total, view.routes_done), (0, 0, false), "a new build starts its own count");
        status.finish(&hub, BuildOutcome::Cancelled);
        for i in 0..OUTCOMES_KEPT + 2 {
            status.claim(&hub, Some(format!("b{i}"))).ok().unwrap();
            status.finish(&hub, BuildOutcome::Complete(1));
        }
        let outcomes = status.snapshot().outcomes;
        assert_eq!(outcomes.len(), OUTCOMES_KEPT, "only the newest are kept");
        assert_eq!(outcomes.last().and_then(|o| o.attempt.as_deref()), Some(format!("b{}", OUTCOMES_KEPT + 1).as_str()));
    }

    #[tokio::test]
    async fn the_final_event_names_its_attempt() {
        let hub = sentryusb_ws::Hub::new();
        let mut rx = hub.subscribe();
        let status = ExportStatus::default();
        status.claim(&hub, Some("mine".into())).ok().unwrap();
        status.finish(&hub, BuildOutcome::Failed("disk full".into()));
        let seen = events(&mut rx, "error").await;
        assert_eq!(seen.last().unwrap()["attempt"], "mine");
    }

    /// The export route behind the same kind of compression layer the server uses.
    fn compressed_app(store: Arc<DriveStore>, dir: std::path::PathBuf) -> axum::Router {
        use axum::routing::get;
        let seq = Arc::new(std::sync::atomic::AtomicU32::new(10));
        let status = Arc::new(ExportStatus::default());
        let head_status = status.clone();
        axum::Router::new()
            .route(
                "/api/drives/data/download",
                get(move |headers: axum::http::HeaderMap| {
                    let (store, dir, seq, status) = (store.clone(), dir.clone(), seq.clone(), status.clone());
                    async move {
                        let hub = sentryusb_ws::Hub::new();
                        let cancel = match status.claim(&hub, None) {
                            Ok(cancel) => cancel,
                            Err(refused) => return axum::response::IntoResponse::into_response(refused.status()),
                        };
                        let path = export_path(&dir, seq.fetch_add(1, Ordering::SeqCst));
                        let enc = ExportEncoding::of(&headers, axum::http::Version::HTTP_11).unwrap_or(PLAIN);
                        export_download(store, hub, status, cancel, path, enc, None).await
                    }
                })
                .head(move |headers: axum::http::HeaderMap| {
                    let status = head_status.clone();
                    async move { download_head_for(&status, ExportEncoding::of(&headers, axum::http::Version::HTTP_11), false).await }
                }),
            )
            // As the server stacks them: its own compression layer, and the
            // export's own choice made outside it.
            .layer(crate::router::compression_layer())
            .layer(axum::middleware::map_request(export_encoding))
    }

    fn clone_request(req: &axum::http::Request<axum::body::Body>) -> axum::http::Request<axum::body::Body> {
        let mut out = axum::http::Request::builder().method(req.method()).uri(req.uri()).version(req.version());
        for (k, v) in req.headers() {
            out = out.header(k, v);
        }
        out.body(axum::body::Body::empty()).unwrap()
    }

    async fn fetch(app: &axum::Router, accept: Option<&str>) -> (axum::http::HeaderMap, Vec<u8>) {
        use tower::ServiceExt;
        let mut req = axum::http::Request::get("/api/drives/data/download");
        if let Some(a) = accept {
            req = req.header(axum::http::header::ACCEPT_ENCODING, a);
        }
        let req = req.body(axum::body::Body::empty()).unwrap();
        // The previous download's sending task may still be ending.
        let mut response = app.clone().oneshot(clone_request(&req)).await.unwrap();
        for _ in 0..200 {
            if response.status() != StatusCode::CONFLICT {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            response = app.clone().oneshot(clone_request(&req)).await.unwrap();
        }
        assert_eq!(response.status(), StatusCode::OK);
        let headers = response.headers().clone();
        (headers, axum::body::to_bytes(response.into_body(), 64 << 20).await.unwrap().to_vec())
    }

    #[tokio::test]
    async fn behind_the_compression_layer_each_client_gets_one_encoding_of_the_same_json() {
        use tokio::io::AsyncReadExt;
        let dir = tempfile::tempdir().unwrap();
        let app = compressed_app(store_with_routes(dir.path(), 5), dir.path().to_path_buf());
        let encodings = |h: &axum::http::HeaderMap| h.get_all(axum::http::header::CONTENT_ENCODING).iter().map(|v| v.to_str().unwrap().to_string()).collect::<Vec<_>>();
        let varies = |h: &axum::http::HeaderMap| h.get_all(axum::http::header::VARY).iter().count();

        let (h, plain) = fetch(&app, None).await;
        assert!(encodings(&h).is_empty());
        serde_json::from_slice::<serde_json::Value>(&plain).expect("plain JSON");

        let (h, gz) = fetch(&app, Some("gzip, deflate, br, zstd")).await;
        assert_eq!(encodings(&h), ["gzip"], "ours, not the layer's");
        assert_eq!(varies(&h), 1);
        assert_eq!(gz[8], 4, "gzip XFL 4: the fastest level");
        let mut decoded = Vec::new();
        async_compression::tokio::bufread::GzipDecoder::new(&gz[..]).read_to_end(&mut decoded).await.unwrap();
        assert_eq!(decoded, plain);

        let (h, br_only) = fetch(&app, Some("br, zstd")).await;
        assert!(encodings(&h).is_empty(), "a client without gzip gets it plain, never re-encoded by the layer");
        assert_eq!(br_only, plain);

        // The layer and the export agree even on odd headers.
        let (h, _) = fetch(&app, Some("gzip;q=0, gzip;q=1, *;q=0")).await;
        assert_eq!(encodings(&h), ["gzip"]);
        assert!(leftovers(dir.path()).is_empty());
    }

    #[test]
    fn gzip_follows_accept_encoding() {
        let accepts = |v: &str| {
            let mut h = axum::http::HeaderMap::new();
            h.insert(axum::http::header::ACCEPT_ENCODING, v.parse().unwrap());
            accepts_gzip(&h)
        };
        assert!(accepts("gzip, deflate, br, zstd"));
        assert!(accepts("GZIP"));
        assert!(accepts("x-gzip"));
        assert!(accepts("br;q=1.0, gzip;q=0.5"));
        assert!(accepts("gzip;q=0.001"));
        assert!(accepts("gzip;q=1.000"));
        assert!(accepts("*"));
        assert!(!accepts("br"));
        assert!(!accepts("identity"));
        assert!(!accepts("gzip;q=0, br"));
        assert!(!accepts("gzip; q=0.0"));
        assert!(!accepts("gzip;q=0, *"));
        for bad in ["oops", "2", "1.5", "0.0001", "NaN", "inf", "-1", "1.001", ""] {
            assert!(!accepts(&format!("gzip;q={bad}")), "q={bad} is not a valid weight");
        }
        assert!(accepts("gzip;q=oops, *"));
        assert!(!accepts_gzip(&axum::http::HeaderMap::new()));
    }

    #[test]
    fn only_requests_no_answer_can_satisfy_are_turned_away() {
        let ok = |v: Option<&str>| {
            let mut h = axum::http::HeaderMap::new();
            if let Some(v) = v {
                h.insert(axum::http::header::ACCEPT_ENCODING, v.parse().unwrap());
            }
            ExportEncoding::of(&h, axum::http::Version::HTTP_11).is_some()
        };
        assert!(ok(None));
        assert!(ok(Some("gzip")));
        assert!(ok(Some("identity;q=0, gzip")));
        assert!(ok(Some("*;q=0, identity")));
        assert!(ok(Some("zstd")), "plain is still acceptable");
        assert!(ok(Some("br")), "plain is still acceptable");
        assert!(!ok(Some("identity;q=0")));
        assert!(!ok(Some("identity;q=0, *;q=0")));
        assert!(!ok(Some("*;q=0")));
        assert!(!ok(Some("br, zstd, identity;q=0")), "only plain or gzip is sent");

        let of = |v: &str, version| {
            let mut h = axum::http::HeaderMap::new();
            h.insert(axum::http::header::ACCEPT_ENCODING, v.parse().unwrap());
            ExportEncoding::of(&h, version)
        };
        use axum::http::Version;
        assert_eq!(of("gzip, identity;q=0", Version::HTTP_11), Some(ExportEncoding { gzip: true, identity_refused: true }));
        assert_eq!(of("gzip", Version::HTTP_10), Some(PLAIN), "HTTP/1.0 gets the plain file with its length");
        assert_eq!(of("gzip, identity;q=0", Version::HTTP_10), None);
    }

    #[tokio::test]
    async fn a_busy_refusal_says_so_and_honors_a_refused_plain() {
        use tokio::io::AsyncReadExt;
        let plain = ClaimRefused::Busy.response(PLAIN).await;
        assert_eq!(plain.status(), StatusCode::CONFLICT);
        assert_eq!(plain.headers()[axum::http::header::CACHE_CONTROL], "no-store");
        let body: serde_json::Value = serde_json::from_slice(&axum::body::to_bytes(plain.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(body["phase"], "refused");
        let stopping: serde_json::Value =
            serde_json::from_slice(&axum::body::to_bytes(ClaimRefused::Stopping.response(PLAIN).await.into_body(), 4096).await.unwrap()).unwrap();
        assert!(stopping.get("phase").is_none(), "only a busy refusal is a refusal of the click");

        let gz = ClaimRefused::Busy.response(ExportEncoding { gzip: true, identity_refused: true }).await;
        assert_eq!(gz.headers()[axum::http::header::CONTENT_ENCODING], "gzip");
        let bytes = axum::body::to_bytes(gz.into_body(), 4096).await.unwrap();
        let mut json = Vec::new();
        async_compression::tokio::bufread::GzipDecoder::new(&bytes[..]).read_to_end(&mut json).await.unwrap();
        assert_eq!(serde_json::from_slice::<serde_json::Value>(&json).unwrap()["phase"], "refused");
    }

    async fn wait_free(status: &ExportStatus) {
        for _ in 0..200 {
            if status.availability().is_ok() {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("the export slot never freed");
    }

    #[tokio::test]
    async fn the_slot_stays_taken_until_the_body_has_ended() {
        for gzip in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let store = store_with_routes(dir.path(), 1);
            let hub = sentryusb_ws::Hub::new();
            let status = Arc::new(ExportStatus::default());
            let enc = ExportEncoding { gzip, identity_refused: false };
            let cancel = status.claim(&hub, None).ok().unwrap();
            let response = export_download(store.clone(), hub.clone(), status.clone(), cancel, export_path(dir.path(), 1), enc, None).await;
            assert_eq!(response.headers().get(axum::http::header::CONTENT_LENGTH).is_some(), !gzip, "plain carries its length");
            // The sender has read the whole small file into the queue.
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            assert!(matches!(status.availability(), Err(ClaimRefused::Busy)), "unread body: still one export at a time");
            let body = axum::body::to_bytes(response.into_body(), 64 << 20).await.unwrap();
            assert!(!body.is_empty());
            wait_free(&status).await;
        }
    }

    #[tokio::test]
    async fn an_unread_tail_is_dropped_after_the_stall_limit() {
        let dir = tempfile::tempdir().unwrap();
        let store = store_with_routes(dir.path(), 1);
        let hub = sentryusb_ws::Hub::new();
        let status = quick_stall();
        let cancel = status.claim(&hub, None).ok().unwrap();
        let response = export_download(store, hub.clone(), status.clone(), cancel, export_path(dir.path(), 1), PLAIN, None).await;
        tokio::time::sleep(std::time::Duration::from_millis(800)).await;
        assert!(status.availability().is_ok(), "the whole file sat in the queue, untaken");
        use http_body_util::BodyExt;
        let mut body = response.into_body();
        let first = body.frame().await.expect("the body ends with an error");
        assert!(first.is_err(), "a client that comes back gets the error first, not the stale queue");
    }

    #[tokio::test]
    async fn a_client_stalled_on_the_last_chunk_is_dropped_too() {
        use http_body_util::BodyExt;
        let dir = tempfile::tempdir().unwrap();
        let store = store_with_routes(dir.path(), 1);
        let hub = sentryusb_ws::Hub::new();
        let status = quick_stall();
        let cancel = status.claim(&hub, None).ok().unwrap();
        let response = export_download(store, hub.clone(), status.clone(), cancel, export_path(dir.path(), 1), PLAIN, None).await;
        let mut body = response.into_body();
        // The whole small export, then the client stops: the body is never
        // polled again for its end.
        let first = body.frame().await.unwrap().unwrap();
        assert!(!first.into_data().unwrap().is_empty());
        assert!(matches!(status.availability(), Err(ClaimRefused::Busy)));
        tokio::time::sleep(std::time::Duration::from_millis(800)).await;
        assert!(status.availability().is_ok(), "the stall limit applies to the last chunk too");
        drop(body);
    }

    #[test]
    fn a_staged_file_that_cannot_be_removed_fails_the_build() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let locked = dir.path().join("locked");
        std::fs::create_dir(&locked).unwrap();
        let path = export_path(&locked, 1);
        std::fs::write(&path, b"{}").unwrap();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o500)).unwrap();
        if std::fs::remove_file(&path).is_ok() {
            return; // running as root: permissions do not stop removal
        }
        let hub = sentryusb_ws::Hub::new();
        let (status, _cancel) = claimed(&hub);
        let mut end = BuildEnd { status: status.clone(), hub: hub.clone(), path: path.clone(), finished: false, _work: None };
        let (phase, error) = end.finish(BuildOutcome::Complete(2));
        assert_eq!(phase, "error");
        assert!(error.unwrap_or_default().contains("could not remove"), "the build's own error");
        assert!(status.snapshot().last_error.unwrap_or_default().contains("could not remove"));
        // A cancelled or failed build's leftover is reported too.
        for outcome in [BuildOutcome::Cancelled, BuildOutcome::Failed("disk full".into())] {
            let _ = status.claim(&hub, None).ok().unwrap();
            let mut end = BuildEnd { status: status.clone(), hub: hub.clone(), path: path.clone(), finished: false, _work: None };
            assert_eq!(end.finish(outcome).0, "error");
            assert!(status.snapshot().last_error.unwrap_or_default().contains("could not be removed"));
        }
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o700)).unwrap();
    }

    #[tokio::test]
    async fn shutdown_waits_for_a_download_sender() {
        let dir = tempfile::tempdir().unwrap();
        let store = store_with_routes(dir.path(), 4000);
        let hub = sentryusb_ws::Hub::new();
        let status = Arc::new(ExportStatus::default());
        let cancel = status.claim(&hub, None).ok().unwrap();
        let response = export_download(store, hub.clone(), status.clone(), cancel, export_path(dir.path(), 1), PLAIN, None).await;
        let idle = tokio::spawn({
            let status = status.clone();
            async move { status.idle().await }
        });
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert!(!idle.is_finished(), "the sender is still running");
        drop(response);
        tokio::time::timeout(std::time::Duration::from_secs(2), idle).await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn head_and_get_answer_alike_through_the_server_stack() {
        use tower::ServiceExt;
        let dir = tempfile::tempdir().unwrap();
        let app = compressed_app(store_with_routes(dir.path(), 3), dir.path().to_path_buf());
        let send = |method: &'static str, accept: &'static str| {
            let app = app.clone();
            async move {
                let req = axum::http::Request::builder()
                    .method(method)
                    .uri("/api/drives/data/download")
                    .header(axum::http::header::ACCEPT_ENCODING, accept);
                app.oneshot(req.body(axum::body::Body::empty()).unwrap()).await.unwrap()
            }
        };
        for accept in ["br", "gzip, br", "br, zstd", "gzip;q=0, gzip;q=1, *;q=0", "identity;q=0, *;q=0", "zstd, identity;q=0"] {
            let head = send("HEAD", accept).await;
            let get = send("GET", accept).await;
            assert_eq!(head.status(), get.status(), "{accept}");
            assert_eq!(
                head.headers().get(axum::http::header::CONTENT_ENCODING),
                get.headers().get(axum::http::header::CONTENT_ENCODING),
                "{accept}"
            );
            if head.status() == StatusCode::OK {
                assert!(head.headers().get(axum::http::header::CONTENT_LENGTH).is_none_or(|v| v != "0"), "no Content-Length: 0");
            }
            let _ = axum::body::to_bytes(get.into_body(), 64 << 20).await;
        }
        assert_eq!(send("GET", "identity;q=0, *;q=0").await.status(), StatusCode::NOT_ACCEPTABLE);
        assert_eq!(send("POST", "zstd, identity;q=0").await.status(), StatusCode::METHOD_NOT_ALLOWED, "only GET and HEAD are the export's");
        assert!(leftovers(dir.path()).is_empty(), "a 406 builds nothing");

        let old = axum::http::Request::get("/api/drives/data/download")
            .version(axum::http::Version::HTTP_10)
            .header(axum::http::header::ACCEPT_ENCODING, "gzip")
            .body(axum::body::Body::empty())
            .unwrap();
        let r = app.clone().oneshot(old).await.unwrap();
        assert!(r.headers().get(axum::http::header::CONTENT_ENCODING).is_none(), "HTTP/1.0 gets it plain");
        let len: usize = r.headers()[axum::http::header::CONTENT_LENGTH].to_str().unwrap().parse().unwrap();
        assert_eq!(axum::body::to_bytes(r.into_body(), 64 << 20).await.unwrap().len(), len);
    }

    fn quick_stall() -> Arc<ExportStatus> {
        Arc::new(ExportStatus { stall_limit: std::time::Duration::from_millis(300), ..ExportStatus::default() })
    }

    #[tokio::test]
    async fn a_download_that_takes_nothing_is_dropped_and_frees_the_slot() {
        let dir = tempfile::tempdir().unwrap();
        // More than the body's buffer holds, so an unread body stalls.
        let store = store_with_routes(dir.path(), 4000);
        let hub = sentryusb_ws::Hub::new();
        let status = quick_stall();
        let cancel = status.claim(&hub, None).ok().unwrap();
        let stalled = export_download(store, hub.clone(), status.clone(), cancel, export_path(dir.path(), 1), PLAIN, None).await;
        assert!(matches!(status.availability(), Err(ClaimRefused::Busy)), "one export at a time, download included");
        tokio::time::sleep(std::time::Duration::from_millis(800)).await;
        assert!(status.availability().is_ok(), "a client that stopped reading does not block exports");
        assert_eq!(status.state().streaming, 0);
        let read = axum::body::to_bytes(stalled.into_body(), 64 << 20).await;
        assert!(read.is_err(), "the client sees a failed download, not a short file");
    }

    #[tokio::test]
    async fn a_slow_download_that_keeps_reading_keeps_its_place() {
        use http_body_util::BodyExt;
        let dir = tempfile::tempdir().unwrap();
        let store = store_with_routes(dir.path(), 4000);
        let hub = sentryusb_ws::Hub::new();
        let status = quick_stall();
        let cancel = status.claim(&hub, None).ok().unwrap();
        let response = export_download(store, hub.clone(), status.clone(), cancel, export_path(dir.path(), 1), PLAIN, None).await;
        let started = std::time::Instant::now();
        let mut body = response.into_body();
        let mut bytes = Vec::new();
        while let Some(frame) = body.frame().await {
            bytes.extend_from_slice(&frame.expect("no stall error").into_data().unwrap());
            if started.elapsed() < std::time::Duration::from_millis(900) {
                assert!(matches!(status.availability(), Err(ClaimRefused::Busy)), "still sending");
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        assert!(started.elapsed() > std::time::Duration::from_millis(300), "the download outlasted the stall limit");
        serde_json::from_slice::<serde_json::Value>(&bytes).expect("complete JSON");
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(status.availability().is_ok());
    }

    #[test]
    fn a_build_whose_request_went_away_does_not_complete() {
        let hub = sentryusb_ws::Hub::new();
        let status = ExportStatus::default();
        let cancel = status.claim(&hub, Some("gone".into())).ok().unwrap();
        cancel.store(true, Ordering::SeqCst);
        assert_eq!(status.finish(&hub, BuildOutcome::Complete(1)), "cancelled");
    }

    #[tokio::test]
    async fn idle_waits_for_the_running_build() {
        let hub = sentryusb_ws::Hub::new();
        let status = Arc::new(ExportStatus::default());
        status.idle().await;
        status.claim(&hub, None).ok().unwrap();
        let waiter = tokio::spawn({
            let status = status.clone();
            async move { status.idle().await }
        });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(!waiter.is_finished());
        status.finish(&hub, BuildOutcome::Cancelled);
        tokio::time::timeout(std::time::Duration::from_secs(2), waiter).await.unwrap().unwrap();
    }

    #[test]
    fn a_build_that_completes_after_shutdown_started_is_cancelled() {
        let hub = sentryusb_ws::Hub::new();
        let status = ExportStatus::default();
        status.claim(&hub, Some("late".into())).ok().unwrap();
        status.begin_shutdown();
        assert_eq!(status.finish(&hub, BuildOutcome::Complete(1)), "cancelled");
        assert_eq!(status.snapshot().outcomes.last().map(|o| o.phase), Some("cancelled"));
    }

    #[test]
    fn remove_export_files_clears_the_partial_too() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(format!("{}9-9-9.json", EXPORT_PREFIX)).to_string_lossy().into_owned();
        std::fs::write(&path, b"x").unwrap();
        std::fs::write(format!("{}.tmp", path), b"x").unwrap();
        remove_export_files(&path).unwrap();
        remove_export_files(&path).expect("already gone is fine");
        assert!(!std::path::Path::new(&path).exists());
        assert!(!std::path::Path::new(&format!("{}.tmp", path)).exists());
    }
}
