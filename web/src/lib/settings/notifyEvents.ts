// The per-event switches: the `notify_<type>` preferences the Notifications
// page's Events tab edits (crates/api/src/notification_center.rs). Each is
// on unless set to false.
export const EVENTS: { key: string; label: string }[] = [
  { key: "notify_archive_start", label: "Archive started" },
  { key: "notify_archive_complete", label: "Archive finished" },
  { key: "notify_archive_error", label: "Archive failed" },
  { key: "notify_update", label: "Update available" },
  { key: "notify_keep_awake_failure", label: "Keep-awake failed" },
  { key: "notify_storage_repair", label: "Storage repair" },
  { key: "notify_rtc_battery", label: "Clock battery low" },
  { key: "notify_drives", label: "New drives" },
  { key: "notify_temperature", label: "Pi temperature" },
  { key: "notify_keep_accessory", label: "Keep Accessory changes" },
  { key: "notify_music_sync", label: "Music sync" },
]

/** A stored `notify_*` value: the server writes "true"/"false"; unset means on. */
export function eventOn(value: unknown): boolean {
  return value !== false && value !== "false"
}
