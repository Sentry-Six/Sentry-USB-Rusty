const API_BASE = "/api"

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: {
      "Content-Type": "application/json",
      ...options?.headers,
    },
    ...options,
  })
  if (!res.ok) {
    throw new Error(`API error: ${res.status} ${res.statusText}`)
  }
  return res.json() as Promise<T>
}

export interface ManagedStorageHealth {
  state: "healthy" | "recovering" | "warn" | "fail" | "unknown"
  message: string
  reserve_bytes: number
  free_bytes: number
  total_bytes: number
  cleanup_state: string
  cleanup_sampled_at?: number | null
}

export interface PiStatus {
  cpu_temp: string
  num_snapshots: string
  snapshot_oldest: string
  snapshot_newest: string
  total_space: string
  free_space: string
  uptime: string
  drives_active: string
  /** UDC host-link state; unlike drives_active, "configured" confirms enumeration. */
  udc_state?: string
  /** Seconds since the car last wrote to cam_disk.bin, -1 when unknown. */
  cam_last_write_secs?: number
  wifi_adapters?: Array<{
    device: string
    ssid: string
    ip: string
    freq: string
    band?: string | null
    channel?: number | null
    connected: boolean
    strength: string
    signal_dbm?: number | null
    link_rx_mbps?: number | null
    link_tx_mbps?: number | null
    rx_bps: number
    tx_bps: number
    rate_state: string
  }>
  wifi_ssid: string
  wifi_strength: string
  wifi_ip: string
  ether_ip: string
  ether_speed: string
  fan_speed: string
  /** Measured incoming 5V rail, in volts; absent when the sensor is unavailable. */
  supply_voltage?: number | null
  sbc_model?: string
  /** Negative dBm value parsed from iwconfig. */
  wifi_signal_dbm?: number
  wifi_rx_bps?: number
  wifi_tx_bps?: number
  ether_rx_bps?: number
  ether_tx_bps?: number
  wifi_rate_state?: string
  ether_rate_state?: string
  wifi_sample_age_ms?: number | null
  ether_sample_age_ms?: number | null
  sampled_at?: number
  storage_health?: ManagedStorageHealth
}

export interface DriveStats {
  latest_drive_end?: string | null
  drives_count: number
  routes_count: number
  processed_count: number
  total_distance_km: number
  total_distance_mi: number
  total_duration_ms: number
  fsd_engaged_ms: number
  fsd_distance_km: number
  fsd_distance_mi: number
  fsd_percent: number
  fsd_disengagements: number
  fsd_accel_pushes: number
  autosteer_engaged_ms: number
  autosteer_distance_km: number
  autosteer_distance_mi: number
  tacc_engaged_ms: number
  tacc_distance_km: number
  tacc_distance_mi: number
  assisted_percent: number
}

export interface ArchiveCycle {
  id: string
  cancelling: boolean
}

/** The drive-data download build (GET /api/drives/data/export-status). */
export interface DriveExportStatus {
  running: boolean
  routes: number
  total: number
  routesDone: boolean
  /** Orders this reply against "drive_export" events. */
  boot: number
  rev: number
  attempt?: string
  /** How the last build ended, for a page that missed its final event. */
  lastPhase?: "complete" | "cancelled" | "error"
  lastError?: string
  lastAttempt?: string
  /** Results of recent clicks, newest last: how each build ended, or "refused" for one turned away. */
  outcomes?: { phase: "complete" | "cancelled" | "error" | "refused"; error?: string; attempt?: string }[]
}

export interface DriveStatus {
  running: boolean
  routes_count: number
  processed_count: number
  phase?: string
  current?: number
  total?: number
  archiving?: boolean
  process_current?: number
  process_total?: number
  archive_cycle?: ArchiveCycle | null
  job_id?: string
  started_at?: number
  sampled_at?: number
  eta_seconds?: number | null
  eta_state?: string
  /** Bytes still to copy in this archive; null when the sizes could not be read. */
  bytes_remaining?: number | null
  process_eta_seconds?: number | null
  process_eta_state?: string
  process_job_id?: string
  process_started_at?: number
  process_sampled_at?: number
}

export interface EventMeta {
  timestamp?: string
  city?: string
  reason?: string
  camera?: string
  latitude?: string
  longitude?: string
}

export interface ClipGroup {
  name: string
  clips: ClipEntry[]
  hasMore?: boolean
}

export interface ClipEntry {
  date: string
  path: string
  files: string[]
  event?: EventMeta
}

export interface StorageBreakdown {
  cam_size: number
  /** The car's own downloads (Tidal) on the dashcam drive; older Pis leave it out. */
  car_downloads_size?: number
  /** The same space per service, named as the car's folders are ("Tidal"). */
  car_downloads?: { name: string; size: number }[]
  music_size: number
  lightshow_size: number
  boombox_size: number
  snapshots_size: number
  total_space: number
  free_space: number
  storage_health?: ManagedStorageHealth
}

interface FSDDayStats {
  date: string
  dayName: string
  disengagements: number
  accelPushes: number
  fsdPercent: number
  drives: number
  fsdDistanceKm?: number
  fsdDistanceMi?: number
  totalDurationMs?: number
  fsdEngagedMs?: number
}

export interface FSDAnalytics {
  period: string
  period_start: string
  total_drives: number
  fsd_sessions: number
  fsd_percent: number
  today_percent: number
  best_day: string
  best_day_percent: number
  fsd_engaged_ms: number
  fsd_distance_km: number
  fsd_distance_mi: number
  total_distance_km: number
  total_distance_mi: number
  disengagements: number
  accel_pushes: number
  daily: FSDDayStats[]
  fsd_grade: string
  streak_days: number
  fsd_time_formatted: string
  avg_disengagements_per_drive: number
  avg_accel_pushes_per_drive: number
  autosteer_engaged_ms: number
  autosteer_distance_km: number
  autosteer_distance_mi: number
  tacc_engaged_ms: number
  tacc_distance_km: number
  tacc_distance_mi: number
  assisted_percent: number
}

export interface SafetyScoreBreakdown {
  score: number
  hardBrakePct: number
  aggrTurnPct: number
  speedingPct: number
  nightPct: number
  hardBrakePenalty: number
  aggrTurnPenalty: number
  speedingPenalty: number
  nightPenalty: number
  fsdSharePct: number
  fsdReliefPct: number
}

export interface SafetyDayStats {
  date: string
  dayName: string
  score: number | null
  drives: number
  distanceMi: number
  distanceKm: number
  hardBrakeEvents: number
  aggrTurnEvents: number
  speedingMs: number
  nightMi: number
  nightMs: number
  nightWeightedMs: number
  movingMs: number
  imuMovingMs: number
  manualMovingMs: number
  hardBrakeMs: number
  aggrTurnMs: number
  brakeAnyMs: number
  turnAnyMs: number
  coveragePct: number
  eligible: boolean
}

export interface SafetyAnalytics {
  modelId: string
  modelLabel: string
  period: string
  periodStart: string
  totalDrives: number
  scoredDrives: number
  compatibleDays: number
  compatibleDistanceMi: number
  totalNativeDistanceMi: number
  coveragePct: number
  unavailableFactors: string[]
  score: SafetyScoreBreakdown | null
  totalDistanceMi: number
  totalDistanceKm: number
  movingMs: number
  imuMovingMs: number
  nightMs: number
  nightWeightedMs: number
  manualMovingMs: number
  hardBrakeEvents: number
  hardBrakeMs: number
  aggrTurnEvents: number
  aggrTurnMs: number
  speedingMs: number
  brakeAnyMs: number
  turnAnyMs: number
  nightMi: number
  nightKm: number
  assistedPercent: number
  fsdDisengagements: number
  daily: SafetyDayStats[]
  bestDay: string
  bestDayScore: number | null
}

export interface TelemetryFrame {
  t: number
  lat: number
  lng: number
  speed_mps: number
  gear: number
  autopilot: number
  /** Accelerator pedal: a share (0-1) or a percentage (0-100), depending on the car. See accelPercent. */
  accel_pos: number
  // Sent by Sentry USB versions that read them from the video; absent before.
  /** Bits: 1 left blinker, 2 right blinker, 4 brake, 8 accelerator. */
  flags?: number
  accel_mps2_x?: number
  accel_mps2_y?: number
  steering_angle_deg?: number
}

export interface ClipTelemetry {
  frames: TelemetryFrame[]
  duration_sec: number
  has_gps: boolean
  has_autopilot: boolean
}

export const api = {
  cancelArchive: (cycleId: string) => request<{ success: boolean }>("/system/cancel-archive", {
    method: "POST",
    body: JSON.stringify({ cycle_id: cycleId }),
  }),
  // Travel Mode keeps the USB gadget connected while archiving. Omitted
  // optional cadence and retry flags leave their persisted values unchanged.
  getTravelMode: () =>
    request<{
      enabled: boolean
      half_snapshots: boolean
      fast_retry: boolean
      snapshot_interval_sec: number
    }>("/travel-mode/status"),
  setTravelMode: (enabled: boolean, halfSnapshots?: boolean, fastRetry?: boolean) =>
    request<{
      ok: boolean
      enabled: boolean
      half_snapshots: boolean
      fast_retry: boolean
      snapshot_interval_sec: number
    }>("/travel-mode", {
      method: "POST",
      body: JSON.stringify({
        enabled,
        ...(halfSnapshots === undefined ? {} : { half_snapshots: halfSnapshots }),
        ...(fastRetry === undefined ? {} : { fast_retry: fastRetry }),
      }),
    }),
  getStatus: (signal?: AbortSignal) => request<PiStatus>("/status", { signal }),
  getStorageBreakdown: (signal?: AbortSignal) => request<StorageBreakdown>("/status/storage", { signal }),
  getDriveStats: (signal?: AbortSignal) => request<DriveStats>("/drives/stats", { signal }),
  getDriveStatus: (signal?: AbortSignal) => request<DriveStatus>("/drives/status", { signal }),
  getDriveExportStatus: (signal?: AbortSignal) =>
    // Always the live state, never a cached reply.
    request<DriveExportStatus>("/drives/data/export-status", { signal, cache: "no-store" }),
  getFSDAnalytics: (period: string = "week") =>
    request<FSDAnalytics>(`/drives/fsd-analytics?period=${period}`),
  getSafetyAnalytics: (period: string = "month") =>
    request<SafetyAnalytics>(`/drives/safety-analytics?period=${period}`),
  getClipTelemetry: (clipPath: string, file: string, signal?: AbortSignal) =>
    request<ClipTelemetry>(`/clips/telemetry?path=${encodeURIComponent(clipPath)}&file=${encodeURIComponent(file)}`, { signal }),
}
