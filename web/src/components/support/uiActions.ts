import { settingsHref, type SettingsTarget } from "@/lib/settings/areas"

// The buttons the support assistant can offer, by id. The assistant sends
// only an id and a kind; what the button says and does is decided here.
// A stored conversation re-renders its buttons by id, so an id once used
// keeps working, pointed at the nearest place that still exists.

export interface UiAction {
  kind: "navigate" | "setting" | "operation"
  label: string
  path?: string
  endpoint?: string
  confirmation?: string
}

function settings(label: string, target: SettingsTarget): UiAction {
  return { kind: "navigate", label, path: settingsHref(target) }
}

const DRIVE_SIZES: SettingsTarget = { area: "footage", row: "CAM_SIZE" }
const KEEP_AWAKE: SettingsTarget = { area: "car", row: "car-keep-awake-method" }
const HOTSPOT: SettingsTarget = { area: "network", row: "hotspot" }
const COMMUNITY: SettingsTarget = { area: "integrations", row: "community-wraps" }
const BACKUP: SettingsTarget = { area: "system", row: "backup_location" }

export const LOCAL_UI_ACTIONS: Record<string, UiAction> = {
  "open-dashboard": { kind: "navigate", label: "Open Dashboard", path: "/" },
  "open-viewer": { kind: "navigate", label: "Open Viewer", path: "/viewer" },
  "open-files": { kind: "navigate", label: "Open Files", path: "/files" },
  "open-snapshots": { kind: "navigate", label: "Open Snapshots", path: "/snapshots" },
  "open-drives": { kind: "navigate", label: "Open Drives", path: "/drives" },
  "open-charging": { kind: "navigate", label: "Open Charging", path: "/charging" },
  "open-safety-score": { kind: "navigate", label: "Open Safety Score", path: "/safety" },
  "open-fsd-analytics": { kind: "navigate", label: "Open FSD Analytics", path: "/fsd" },
  "open-community": { kind: "navigate", label: "Open Community", path: "/community" },
  "open-lock-chimes": { kind: "navigate", label: "Open Lock Chimes", path: "/community?view=chimes" },
  "open-notifications": { kind: "navigate", label: "Open Notifications", path: "/notifications" },
  "open-terminal": { kind: "navigate", label: "Open Terminal", path: "/terminal" },
  "open-archiveloop-log": {
    kind: "navigate", label: "Open Archiveloop log", path: "/logs?tab=archiveloop",
  },
  "open-bluetooth-log": {
    kind: "navigate", label: "Open Bluetooth log", path: "/logs?tab=bluetooth",
  },
  "open-setup-log": { kind: "navigate", label: "Open Setup log", path: "/logs?tab=setup" },
  "open-diagnostics-log": {
    kind: "navigate", label: "Open Diagnostics", path: "/logs?tab=diagnostics",
  },
  // ── Settings: the nine areas, and groups inside them (?area= and ?row=) ──
  "open-settings-footage": settings("Open Footage & Archive settings", { area: "footage" }),
  "open-settings-car": settings("Open Car settings", { area: "car" }),
  "open-settings-network": settings("Open Network & Remote Access settings", { area: "network" }),
  "open-settings-notifications": settings("Open Notification settings", { area: "notifications" }),
  "open-settings-integrations": settings("Open Integrations settings", { area: "integrations" }),
  "open-settings-display": settings("Open Display & Units settings", { area: "display" }),
  "open-settings-updates": settings("Open Updates", { area: "updates" }),
  "open-settings-security": settings("Open Security & Privacy settings", { area: "security" }),
  "open-settings-system": settings("Open System & Maintenance", { area: "system" }),
  "open-settings-drive-sizes": settings("Open drive sizes", DRIVE_SIZES),
  "open-settings-storage-repair": settings("Open storage health and repair", { area: "footage", row: "storage-health" }),
  "open-settings-bluetooth": settings("Open Bluetooth pairing", { area: "car", row: "car-ble-pairing" }),
  "open-settings-keep-awake": settings("Open Keep the car awake", KEEP_AWAKE),
  "open-settings-hotspot": settings("Open Hotspot settings", HOTSPOT),
  "open-settings-away-mode": settings("Open Away Mode", { area: "network", row: "away-mode" }),
  "open-settings-sentry-cloud": settings("Open Sentry Cloud pairing", { area: "network", row: "sentry-cloud" }),
  "open-settings-home-assistant": settings("Open Home Assistant connections", { area: "integrations", row: "home-assistant" }),
  "open-settings-community": settings("Open Community features", COMMUNITY),
  "open-settings-backup": settings("Open Backup & restore", BACKUP),
  "open-archive-settings": settings("Open Archive settings", { area: "footage", row: "ARCHIVE_SYSTEM" }),
  "open-travel-mode": { kind: "navigate", label: "Open Travel Mode", path: "/settings?area=network&travel=1" },

  // ── Older ids: the four Settings tabs and the setup wizard's steps, at the nearest new place ──
  "open-device-settings": settings("Open Updates", { area: "updates" }),
  "open-car-network-settings": settings("Open Car settings", { area: "car" }),
  "open-notifications-settings": settings("Open Community features", COMMUNITY),
  "open-system-settings": settings("Open System & Maintenance", { area: "system" }),
  "open-welcome-setup": settings("Open Backup & restore", BACKUP),
  "open-privacy-setup": settings("Open Security & Privacy settings", { area: "security" }),
  "open-network-setup": settings("Open Hotspot settings", HOTSPOT),
  "open-storage-setup": settings("Open drive sizes", DRIVE_SIZES),
  "open-community-setup": settings("Open Community features", COMMUNITY),
  "open-keep-awake-setup": settings("Open Keep the car awake", KEEP_AWAKE),
  "open-notifications-setup": settings("Open Notification settings", { area: "notifications" }),
  "open-security-setup": settings("Open Security & Privacy settings", { area: "security" }),
  "open-advanced-setup": settings("Open System & Maintenance", { area: "system" }),
  "open-review-setup": settings("Open Settings", { area: null }),
  "run-archive-sync": {
    kind: "operation",
    label: "Run Archive Sync",
    endpoint: "/api/system/trigger-sync",
    confirmation: "Trigger Archive Sync now? This starts a local archive cycle using your current archive configuration.",
  },
  "set-archive-sentry-without-recent": {
    kind: "setting",
    label: "Use Sentry Clips, not Recent Clips",
    confirmation:
      "Enable Sentry Clips archiving and disable Recent Clips archiving? Saved Clips and Track Mode will stay unchanged. The configuration will be saved locally and requires a Pi restart before the archive service uses it.",
  },
  "enable-archive-saved": {
    kind: "setting", label: "Enable Saved Clips archiving",
    confirmation: "Enable Saved Clips archiving? Other archive categories will stay unchanged. The saved configuration requires a Pi restart.",
  },
  "disable-archive-saved": {
    kind: "setting", label: "Disable Saved Clips archiving",
    confirmation: "Disable Saved Clips archiving? Other archive categories will stay unchanged. The saved configuration requires a Pi restart.",
  },
  "enable-archive-sentry": {
    kind: "setting", label: "Enable Sentry Clips archiving",
    confirmation: "Enable Sentry Clips archiving? Other archive categories will stay unchanged. The saved configuration requires a Pi restart.",
  },
  "disable-archive-sentry": {
    kind: "setting", label: "Disable Sentry Clips archiving",
    confirmation: "Disable Sentry Clips archiving? Other archive categories will stay unchanged. The saved configuration requires a Pi restart.",
  },
  "enable-archive-recent": {
    kind: "setting", label: "Enable Recent Clips archiving",
    confirmation: "Enable Recent Clips archiving? Other archive categories will stay unchanged. The saved configuration requires a Pi restart.",
  },
  "disable-archive-recent": {
    kind: "setting", label: "Disable Recent Clips archiving",
    confirmation: "Disable Recent Clips archiving? Other archive categories will stay unchanged. The saved configuration requires a Pi restart.",
  },
  "enable-archive-track-mode": {
    kind: "setting", label: "Enable Track Mode archiving",
    confirmation: "Enable Track Mode archiving? Other archive categories will stay unchanged. The saved configuration requires a Pi restart.",
  },
  "disable-archive-track-mode": {
    kind: "setting", label: "Disable Track Mode archiving",
    confirmation: "Disable Track Mode archiving? Other archive categories will stay unchanged. The saved configuration requires a Pi restart.",
  },
}
