use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use tracing::{debug, info, warn};

use crate::client::{body_excerpt, classify_rejection, CloudClient, Rejection};
use crate::credentials_store::UnlockedCreds;
use crate::db_ext;
use crate::encrypt;
use crate::rekey;
use crate::state::{now_ms, CloudStateInner};

const BATCH_LIMIT: i64 = 32;

const MAX_ROUTE_BLOB_B64_LEN: usize = 384 * 1024;

const MAX_BATCH_BODY_BYTES: usize = 14 * 1024 * 1024;

/// Smallest body cap after timeouts; still above one maximum-size route.
const MIN_BATCH_BODY_BYTES: usize = 512 * 1024;

/// Halvings after which a batch is down to a single route.
const MAX_BATCH_SHIFT: u32 = 5;

/// Route count and body cap for a batch after `shift` timed-out uploads.
/// Each timeout halves both, down to one route; the request timeout scales
/// with the body, so a slow uplink keeps making progress.
fn batch_limits(shift: u32) -> (i64, usize) {
    let shift = shift.min(MAX_BATCH_SHIFT);
    ((BATCH_LIMIT >> shift).max(1), (MAX_BATCH_BODY_BYTES >> shift).max(MIN_BATCH_BODY_BYTES))
}

/// Halve the next batch after a timeout; returns the new limits.
fn shrink_batch(state: &CloudStateInner) -> (i64, usize) {
    use std::sync::atomic::Ordering;
    // Only the sweep task changes the shift, so load-then-store cannot race.
    let next = state.upload_batch_shift.load(Ordering::SeqCst).saturating_add(1).min(MAX_BATCH_SHIFT);
    state.upload_batch_shift.store(next, Ordering::SeqCst);
    batch_limits(next)
}

fn is_timeout(error: &crate::client::CloudError) -> bool {
    matches!(error, crate::client::CloudError::Transport(e) if e.is_timeout())
}

const SAFETY_TIMER: Duration = Duration::from_secs(600);

const INTER_BATCH_PAUSE: Duration = Duration::from_millis(50);

fn sync_retry_delay(failures:u32)->Duration {
    if failures==0 {SAFETY_TIMER} else {Duration::from_secs((15u64 << (failures-1).min(6)).min(600))}
}

/// What the sweep loop shows on the Dashboard for its own failures. One
/// failed pass is not shown: the first pass after power-on can run before
/// Wi-Fi is connected. A failure that repeats is shown, and it is cleared by
/// the next clean pass. Before, only a stored route cleared it, so a brief
/// outage stayed on the Dashboard, and held back automatic updates, until
/// the next drive was uploaded.
#[derive(Default)]
struct SweepErrors {
    failed_passes: u32,
    shown: Option<String>,
}

impl SweepErrors {
    /// `error` is the pass's last failure. `stored` is the error the
    /// Dashboard reads; a sweep also writes its own codes there (storage
    /// full, suspended), and those are never cleared here.
    fn pass_finished(&mut self, error: Option<String>, stored: &mut Option<String>) {
        match error {
            Some(error) => {
                self.failed_passes = self.failed_passes.saturating_add(1);
                if self.failed_passes >= 2 {
                    *stored = Some(error.clone());
                    self.shown = Some(error);
                }
            }
            None => {
                self.failed_passes = 0;
                if self.shown.is_some() && *stored == self.shown {
                    *stored = None;
                }
                self.shown = None;
            }
        }
    }
}

pub async fn run_sweep_loop(state: Arc<CloudStateInner>) {
    let mut sync_failures=0u32;
    let mut sweep_errors = SweepErrors::default();
    loop {

        tokio::select! {
            _ = state.notify.notified() => {
                debug!("cloud sweep: woken by Notify");
            }
            _ = tokio::time::sleep(sync_retry_delay(sync_failures.max(sweep_errors.failed_passes))) => {
                debug!("cloud sweep: woken by timer");
                state.archive_cancelled.store(false, std::sync::atomic::Ordering::SeqCst);
            }
        }

        let Some(_work) = sentryusb_drives::archive_control::ArchiveWorkGuard::try_begin() else { continue; };
        if state.archive_cancel_requested() { continue; }
        let mut pass_error: Option<String> = None;
        match sweep_once(state.clone()).await {
            Ok(uploaded) if uploaded > 0 => {
                info!("cloud sweep complete: {} routes uploaded", uploaded);
            }
            Ok(_) => {}
            Err(e) => {
                warn!("cloud sweep error: {}", e);
                sentryusb_drives::archive_control::mark_cycle_failed();
                pass_error = Some(format!("{:#}", e));
            }
        }

        // Route and charge failures are reported independently.
        if state.archive_cancel_requested() { continue; }
        match crate::charges::sweep_once(state.clone()).await {
            Ok(uploaded) if uploaded > 0 => {
                info!("cloud charge sweep complete: {} sessions uploaded", uploaded);
            }
            Ok(_) => {}
            Err(e) => {
                warn!("cloud charge sweep error: {}", e);
                sentryusb_drives::archive_control::mark_cycle_failed();
                pass_error = Some(format!("{:#}", e));
            }
        }

        // Drain deletions after uploads to retire mid-sweep races immediately.
        if state.archive_cancel_requested() { continue; }
        match crate::charge_deletes::sweep_once(state.clone()).await {
            Ok(n) if n > 0 => {
                info!("cloud charge delete sweep: {} sessions retired", n);
            }
            Ok(_) => {}
            Err(e) => {
                warn!("cloud charge delete error: {}", e);
                sentryusb_drives::archive_control::mark_cycle_failed();
                pass_error = Some(format!("{:#}", e));
            }
        }

        sweep_errors.pass_finished(pass_error, &mut *state.last_upload_error.lock().await);

        if state.archive_cancel_requested() { continue; }
        match crate::sync::run_once(state.clone()).await {
            Ok(())=>sync_failures=0,
            Err(e) if crate::sync::work_pending(&e)=>{sync_failures=1;sentryusb_drives::archive_control::mark_cycle_failed();},
            Err(e)=>{sentryusb_drives::archive_control::mark_cycle_failed();sync_failures=sync_failures.saturating_add(1);warn!("cloud sync error: {}",e);}
        }
    }
}

/// Prepared upload batch with source-file data for acknowledgement handling.
struct PreparedBatch {
    pending: Vec<db_ext::PendingRoute>,
    wire_routes: Vec<UploadRoute>,
    wrapped_by_file: std::collections::HashMap<String, String>,
}

async fn sweep_once(state: Arc<CloudStateInner>) -> Result<u32> {
    if state.archive_cancel_requested() { return Ok(0); }

    let creds_snapshot = {
        let g = state.creds.lock().await;
        match g.as_ref() {
            Some(c) => c.clone(),
            None => return Ok(0),
        }
    };

    let unlocked = UnlockedCreds::unlock(&creds_snapshot).or_else(|_| {

        let serial = std::env::var("SENTRYCLOUD_DEV_SERIAL")
            .map(|s| s.into_bytes())
            .map_err(|_| anyhow!("unlock failed and SENTRYCLOUD_DEV_SERIAL unset"))?;
        UnlockedCreds::unlock_with_serial(&creds_snapshot, &serial)
    })?;

    let client =
        CloudClient::new(&creds_snapshot.cloud_base_url).with_bearer(&unlocked.pi_auth_token);

    let metadata_header = {
        use base64::Engine;
        let json = crate::pairing::pi_metadata().to_string();
        base64::engine::general_purpose::STANDARD_NO_PAD.encode(json.as_bytes())
    };

    let mut total_stored: u32 = 0;
    loop {
        if state.archive_cancel_requested() { return Ok(total_stored); }

        let (batch_routes, batch_body_bytes) =
            batch_limits(state.upload_batch_shift.load(std::sync::atomic::Ordering::SeqCst));
        // Route decoding and encryption are synchronous; keep them off async workers.
        let prep = {
            let store = state.store.clone();
            let pi_key = unlocked.pi_key;
            let user_id = creds_snapshot.user_id.clone();
            let pi_id = creds_snapshot.pi_id.clone();
            tokio::task::spawn_blocking(move || -> Result<Option<PreparedBatch>> {
                let mut pending = db_ext::select_pending(&store, batch_routes)
                    .context("select pending routes")?;
                if pending.is_empty() {
                    return Ok(None);
                }

                let mut wire_routes: Vec<UploadRoute> = Vec::with_capacity(pending.len());
                // Cache wrapped route keys on acknowledgement for tag sync.
                let mut wrapped_by_file: std::collections::HashMap<String, String> = std::collections::HashMap::new();
                let mut estimated_body_bytes: usize = 64;
                for p in &mut pending {
                    // Embed temperature samples because the telemetry DB remains local.
                    p.route.temp_samples = db_ext::temp_samples_for_route(&store, &p.file);
                    let locations = crate::locations::for_route(&store, &p.route)
                        .context("read clip location evidence")?;
                    let encrypted = encrypt::encrypt_route_with_locations(
                        &p.route,
                        &pi_key,
                        &user_id,
                        &pi_id,
                        p.cloud_route_id.as_deref(),
                        locations.as_ref(),
                    )
                    .with_context(|| format!("encrypt {}", p.file))?;

                    if p.cloud_route_id.is_none() {
                        if let Err(e) = db_ext::cache_route_id(&store, &p.file, &encrypted.route_id) {
                            warn!("cache_route_id failed for {}: {}", p.file, e);
                        }
                    }

                    if encrypted.route_blob_b64.len() > MAX_ROUTE_BLOB_B64_LEN {
                        warn!(
                            "cloud upload: skipping {} (blob {} bytes > {} limit)",
                            p.file,
                            encrypted.route_blob_b64.len(),
                            MAX_ROUTE_BLOB_B64_LEN,
                        );
                        if let Err(e) = db_ext::mark_permanent_skip(&store, &p.file) {
                            warn!("mark_permanent_skip failed for {}: {}", p.file, e);
                        }
                        continue;
                    }

                    let route_json_size = encrypted.route_blob_b64.len()
                        + encrypted.wrapped_route_key_b64.len()
                        + encrypted.route_id.len()
                        + 96;
                    if !wire_routes.is_empty()
                        && estimated_body_bytes + route_json_size > batch_body_bytes
                    {
                        debug!(
                            "cloud upload: capping batch at {} routes (est {} bytes)",
                            wire_routes.len(),
                            estimated_body_bytes,
                        );
                        break;
                    }
                    estimated_body_bytes += route_json_size;

                    wrapped_by_file.insert(p.file.clone(), encrypted.wrapped_route_key_b64.clone());
                    wire_routes.push(UploadRoute {
                        route_id: encrypted.route_id,
                        route_blob: encrypted.route_blob_b64,
                        wrapped_route_key: encrypted.wrapped_route_key_b64,
                        summary_ciphertext: encrypted.summary_ciphertext_b64,
                    });
                }
                Ok(Some(PreparedBatch { pending, wire_routes, wrapped_by_file }))
            })
            .await
            .map_err(|e| anyhow!("upload prep task: {}", e))??
        };
        let PreparedBatch { pending, wire_routes, wrapped_by_file } = match prep {
            Some(v) => v,
            None => {
                // Queue drained: the next backlog starts at full batch size.
                state.upload_batch_shift.store(0, std::sync::atomic::Ordering::SeqCst);
                break;
            }
        };

        if wire_routes.is_empty() {
            break;
        }

        let body = UploadBody {
            pi_id: creds_snapshot.pi_id.clone(),
            routes: wire_routes,
        };
        if state.archive_cancel_requested() { return Ok(total_stored); }
        { let _guard=state.current_credentials(&creds_snapshot).await?; }
        let batch_len = body.routes.len();
        let resp = match client
            .post_json_bearer_with_headers(
                "/api/pi/routes",
                &body,
                &[("X-Sentryusb-Metadata", metadata_header.clone())],
            )
            .await
        {
            Ok(resp) => resp,
            Err(e) => {
                if is_timeout(&e) {
                    let (routes, bytes) = shrink_batch(&state);
                    warn!("cloud upload: batch of {} routes timed out; next batch up to {} routes / {} bytes",
                        batch_len, routes, bytes);
                }
                return Err(anyhow!("upload POST: {}", e));
            }
        };
        let status = resp.status();

        if matches!(status.as_u16(), 401 | 403) {
            let body_text = resp.text().await.unwrap_or_default();
            match classify_rejection(status.as_u16(), &body_text) {
                Rejection::Revoked => {
                    warn!("cloud upload: HTTP {} revoke, wiping credentials", status.as_u16());
                    state.handle_remote_revoke(&creds_snapshot).await;
                    return Err(anyhow!("auth rejected; pi unpaired"));
                }
                Rejection::UserSuspended => {
                    warn!("cloud upload: user_suspended; pausing without unpair");
                    *state.last_upload_error.lock().await =
                        Some("user_suspended".to_string());
                    state.hub.broadcast(
                        "cloud_upload",
                        serde_json::json!({
                            "uploaded": 0,
                            "pending": db_ext::pending_count(&state.store),
                            "error": "user_suspended",
                        }),
                    );
                    return Err(anyhow!("user_suspended; uploads paused"));
                }
                Rejection::Temporary => {
                    // Proxy/CDN block pages and unknown codes keep the pairing.
                    warn!("cloud upload: HTTP {} is not a revoke; retrying later ({})",
                        status.as_u16(), body_excerpt(&body_text));
                    return Err(anyhow!("upload: HTTP {} (temporary)", status.as_u16()));
                }
            }
        }

        if status.as_u16() == 409 {
            let body_text = resp.text().await.unwrap_or_default();
            if body_text.contains("pi_key_stale") {
                info!("cloud upload: pi_key_stale; running rekey");
                match rekey::poll_and_apply(state.clone()).await {
                    Ok(true) => {

                        state.notify.notify_one();
                        return Ok(total_stored);
                    }
                    Ok(false) => {

                        return Ok(total_stored);
                    }
                    Err(e) => {
                        return Err(anyhow!("rekey: {}", e));
                    }
                }
            }
            return Err(anyhow!("upload: HTTP 409 body={}", body_text));
        }

        if !status.is_success() {
            let body_text = resp.text().await.unwrap_or_default();
            return Err(anyhow!("upload: HTTP {} body={}", status, body_text));
        }

        let parsed: UploadResponse = match resp.json().await {
            Ok(parsed) => parsed,
            Err(e) => {
                // The request budget also covers reading the reply.
                if e.is_timeout() {
                    let (routes, bytes) = shrink_batch(&state);
                    warn!("cloud upload: batch of {} routes timed out; next batch up to {} routes / {} bytes",
                        batch_len, routes, bytes);
                }
                return Err(anyhow::Error::new(e).context("parse upload response"));
            }
        };
        let _pairing_guard=state.current_credentials(&creds_snapshot).await?;

        let now_unix = now_ms() / 1000;
        let mut storage_full_seen = false;
        let mut stored_this_batch: u32 = 0;
        for result in &parsed.results {

            let source_file = pending
                .iter()
                .find(|p| {
                    p.cloud_route_id.as_deref() == Some(&result.route_id)
                        || sentryusb_cloud_crypto::ids::route_id_from_path(&p.route.file)
                            == result.route_id
                })
                .map(|p| p.file.as_str());
            match result.status.as_str() {
                "stored" => {
                    stored_this_batch += 1;
                    if let Some(f) = source_file {
                        if let Err(e) = db_ext::mark_uploaded(&state.store, f, now_unix) {
                            warn!("mark_uploaded failed for {}: {}", f, e);
                        }
                        if let Some(wk) = wrapped_by_file.get(f) {
                            if let Err(e) = state.store.set_cloud_wrapped_route_key(f, wk) {
                                warn!("cache wrapped key failed for {}: {}", f, e);
                            }
                        }
                    }
                }
                "duplicate" => {
                    if let Some(f) = source_file {
                        if let Err(e) = db_ext::mark_uploaded(&state.store, f, now_unix) {
                            warn!("mark_uploaded failed for {}: {}", f, e);
                        }
                    }
                }
                "rejected_storage_full" => {
                    storage_full_seen = true;
                }
                "rejected_too_large" => {

                    if let Some(f) = source_file {
                        warn!("cloud upload: rejected_too_large for {} (permanent skip)", f);
                        if let Err(e) = db_ext::mark_permanent_skip(&state.store, f) {
                            warn!("mark_permanent_skip failed for {}: {}", f, e);
                        }
                    }
                }
                "rejected_stale_generation" => {}
                other => {
                    warn!("cloud upload: unexpected status `{}`", other);
                }
            }
        }

        total_stored += stored_this_batch;
        if stored_this_batch > 0 {
            *state.last_upload_error.lock().await = None;
            let pending = db_ext::pending_count(&state.store);
            state.hub.broadcast(
                "cloud_upload",
                serde_json::json!({
                    "uploaded": stored_this_batch,
                    "pending": pending,
                    "error": serde_json::Value::Null,
                }),
            );
        }

        if storage_full_seen {
            *state.last_upload_error.lock().await = Some("storage_full".to_string());

            break;
        }

        drop(_pairing_guard);
        tokio::time::sleep(INTER_BATCH_PAUSE).await;
    }

    Ok(total_stored)
}

#[derive(Serialize)]
struct UploadBody {
    #[serde(rename = "piId")]
    pi_id: String,
    routes: Vec<UploadRoute>,
}

#[derive(Serialize)]
struct UploadRoute {
    #[serde(rename = "routeId")]
    route_id: String,
    #[serde(rename = "routeBlob")]
    route_blob: String,
    #[serde(rename = "wrappedRouteKey")]
    wrapped_route_key: String,
    // Allows list rendering without fetching and decrypting the full route blob.
    #[serde(rename = "summaryCiphertext")]
    summary_ciphertext: String,
}

#[derive(Deserialize)]
struct UploadResponse {
    results: Vec<UploadResult>,
}

#[derive(Deserialize)]
struct UploadResult {
    #[serde(rename = "routeId")]
    route_id: String,
    status: String,
}

#[cfg(test)]
mod retry_tests {
    use super::*;
    #[tokio::test]
    async fn archive_cancel_skips_queued_work_and_the_next_normal_nudge_runs() {
        let state = Arc::new(CloudStateInner::new(
            Arc::new(sentryusb_drives::DriveStore::open_memory().unwrap()),
            sentryusb_ws::Hub::new(), Arc::new(tokio::sync::Notify::new()),
            "https://synthetic.invalid".into(), String::new(), None,
        ));
        let uploader = crate::CloudUploader { inner: state.clone() };
        // If cancelled work even attempts credentials/network preparation it
        // blocks here. This also models a notification queued before Cancel.
        let credentials = state.creds.lock().await;
        uploader.cancel_archive_work();
        assert_eq!(tokio::time::timeout(Duration::from_millis(100), sweep_once(state.clone())).await.unwrap().unwrap(), 0);
        assert_eq!(tokio::time::timeout(Duration::from_millis(100), crate::charges::sweep_once(state.clone())).await.unwrap().unwrap(), 0);
        assert_eq!(tokio::time::timeout(Duration::from_millis(100), crate::charge_deletes::sweep_once(state.clone())).await.unwrap().unwrap(), 0);
        assert!(tokio::time::timeout(Duration::from_millis(100), crate::sync::run_once(state.clone())).await.unwrap().is_ok());
        uploader.nudge();
        assert!(tokio::time::timeout(Duration::from_millis(20), sweep_once(state.clone())).await.is_err());
        drop(credentials);
        assert_eq!(sweep_once(state).await.unwrap(), 0);
    }

    #[test]
    fn timed_out_batches_halve_down_to_one_route_then_reset_when_drained() {
        assert_eq!(batch_limits(0), (BATCH_LIMIT, MAX_BATCH_BODY_BYTES));
        let routes: Vec<_> = (0..=MAX_BATCH_SHIFT + 2).map(|s| batch_limits(s).0).collect();
        assert_eq!(routes, vec![32, 16, 8, 4, 2, 1, 1, 1]);
        assert_eq!(batch_limits(1).1, 7 * 1024 * 1024);
        assert_eq!(batch_limits(u32::MAX), (1, MIN_BATCH_BODY_BYTES));
        // One maximum-size route always fits the smallest body cap.
        const { assert!(MIN_BATCH_BODY_BYTES > MAX_ROUTE_BLOB_B64_LEN + 4096) };
        // The smallest batch's time budget covers its whole body.
        assert!(crate::client::request_timeout(MIN_BATCH_BODY_BYTES) >= Duration::from_secs(30));

        let state = CloudStateInner::new(
            Arc::new(sentryusb_drives::DriveStore::open_memory().unwrap()),
            sentryusb_ws::Hub::new(), Arc::new(tokio::sync::Notify::new()),
            "https://synthetic.invalid".into(), String::new(), None,
        );
        assert_eq!(shrink_batch(&state), (16, 7 * 1024 * 1024));
        assert_eq!(shrink_batch(&state).0, 8);
        for _ in 0..10 { shrink_batch(&state); }
        assert_eq!(shrink_batch(&state), (1, MIN_BATCH_BODY_BYTES));
        assert_eq!(state.upload_batch_shift.load(std::sync::atomic::Ordering::SeqCst), MAX_BATCH_SHIFT);
    }

    #[tokio::test]
    async fn timeouts_are_recognised_on_the_upload_request() {
        use tokio::io::AsyncReadExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        // Accept the request and never answer.
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let _ = socket.read(&mut buf).await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        });
        let client = sentryusb_tls::client();
        let err = client.get(format!("http://{addr}/")).timeout(Duration::from_millis(100))
            .send().await.unwrap_err();
        assert!(is_timeout(&crate::client::CloudError::Transport(err)));
        server.abort();
        let refused = crate::client::CloudError::Http { status: 503, body: String::new() };
        assert!(!is_timeout(&refused));
    }

    #[test]
    fn a_sweep_failure_is_shown_when_it_repeats_and_cleared_by_a_clean_pass() {
        let mut errors = SweepErrors::default();
        let mut stored: Option<String> = None;

        // One failed pass (Wi-Fi not up yet at power-on) is not shown.
        errors.pass_finished(Some("transport".into()), &mut stored);
        assert_eq!(stored, None);
        assert_eq!(errors.failed_passes, 1);
        errors.pass_finished(None, &mut stored);
        assert_eq!((stored.clone(), errors.failed_passes), (None, 0));

        // A failure that repeats is shown, then cleared by a clean pass.
        errors.pass_finished(Some("transport".into()), &mut stored);
        errors.pass_finished(Some("HTTP 500".into()), &mut stored);
        assert_eq!(stored.as_deref(), Some("HTTP 500"));
        errors.pass_finished(None, &mut stored);
        assert_eq!(stored, None);

        // A code a sweep wrote itself is left alone by a clean pass.
        errors.pass_finished(Some("a".into()), &mut stored);
        errors.pass_finished(Some("a".into()), &mut stored);
        stored = Some("storage_full".into());
        errors.pass_finished(None, &mut stored);
        assert_eq!(stored.as_deref(), Some("storage_full"));
        errors.pass_finished(None, &mut stored);
        assert_eq!(stored.as_deref(), Some("storage_full"));
    }

    #[test]
    fn sync_failures_retry_soon_then_back_off_without_exceeding_the_safety_interval() {
        assert_eq!(sync_retry_delay(0),SAFETY_TIMER);
        assert_eq!(sync_retry_delay(1),Duration::from_secs(15));
        let delays:Vec<_>=(1..=12).map(sync_retry_delay).collect();
        assert!(delays.windows(2).all(|pair|pair[1]>=pair[0]));
        assert!(delays.iter().all(|delay|*delay<=SAFETY_TIMER));
        assert_eq!(sync_retry_delay(u32::MAX),SAFETY_TIMER);
    }
}
