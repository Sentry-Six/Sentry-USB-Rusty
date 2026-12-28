import { keepAwakeMethod } from "@/lib/setup/validation"
import { SIZE_FIELDS } from "@/lib/setup/requestBody"
import type { SetupFormData } from "@/lib/setup/types"
import type { AreaId } from "./areas"
import { EVENTS } from "./notifyEvents"

/**
 * How a setting is saved.
 * - "live": saved at once.
 * - "setup": staged, then applied by a setup run, which restarts the Pi.
 */
export type SettingKind = "live" | "setup"

export interface SettingMeta {
  kind: SettingKind
  /** The name the pending-changes list uses. */
  label: string
  area: AreaId
  /** Changing it recreates a drive ("Erases drive"). */
  destructive?: boolean
  /** Shown as dots wherever its value is listed. */
  secret?: boolean
  /** Kept in the preference store, not in sentryusb.conf. */
  pref?: boolean
  /** How stored values read in the pending-changes list. */
  values?: Record<string, string>
  /**
   * A choice the file does not hold as one key (its key starts with "_" and
   * is never sent): its value is read from the other settings.
   */
  derive?: (data: SetupFormData) => string
  /** Follows another row's choice; never listed on its own. */
  quiet?: boolean
}

const ON_OFF = { true: "On", false: "Off" }

function setup(area: AreaId, label: string, extra: Partial<SettingMeta> = {}): SettingMeta {
  return { kind: "setup", area, label, ...extra }
}
function live(area: AreaId, label: string, extra: Partial<SettingMeta> = {}): SettingMeta {
  return { kind: "live", area, label, ...extra }
}
function pref(area: AreaId, label: string): SettingMeta {
  return { kind: "live", area, label, pref: true }
}

/**
 * Notification provider fields, as `[key, label, secret?]`. Secret where the
 * setup wizard hides the field.
 */
const PROVIDER_FIELDS: [string, string, boolean?][] = [
  ["PUSHOVER_USER_KEY", "Pushover user key", true], ["PUSHOVER_APP_KEY", "Pushover app key", true],
  ["GOTIFY_DOMAIN", "Gotify server"], ["GOTIFY_APP_TOKEN", "Gotify app token", true], ["GOTIFY_PRIORITY", "Gotify priority"],
  ["DISCORD_WEBHOOK_URL", "Discord webhook URL", true],
  ["TELEGRAM_CHAT_ID", "Telegram chat ID"], ["TELEGRAM_BOT_TOKEN", "Telegram bot token", true],
  ["IFTTT_EVENT_NAME", "IFTTT event name"], ["IFTTT_KEY", "IFTTT key", true],
  ["SLACK_WEBHOOK_URL", "Slack webhook URL", true],
  ["SIGNAL_URL", "Signal server URL"], ["SIGNAL_FROM_NUM", "Signal from number"], ["SIGNAL_TO_NUM", "Signal to number"],
  ["MATRIX_SERVER_URL", "Matrix server URL"], ["MATRIX_USERNAME", "Matrix username"],
  ["MATRIX_PASSWORD", "Matrix password", true], ["MATRIX_ROOM", "Matrix room"],
  ["AWS_REGION", "AWS SNS region"], ["AWS_ACCESS_KEY_ID", "AWS SNS access key ID", true],
  ["AWS_SECRET_ACCESS_KEY", "AWS SNS secret key", true], ["AWS_SNS_TOPIC_ARN", "AWS SNS topic ARN"],
  ["WEBHOOK_URL", "Webhook URL", true],
  ["NTFY_URL", "ntfy topic URL"], ["NTFY_TOKEN", "ntfy token", true], ["NTFY_PRIORITY", "ntfy priority"],
]

/**
 * Every setting Settings edits: how it is saved, what it is called, and
 * what changing it costs. The rows, the pending bar and the review dialog
 * all read this one table.
 *
 * `BRANCH` and `INSTALL_USER_REQUESTED_PACKAGES` are left out on purpose:
 * the setup run ignores both.
 */
export const SETTINGS_META: Record<string, SettingMeta> = {
  // ── Footage & Archive ──
  ARCHIVE_SYSTEM: setup("footage", "Archive to", { values: { nfs: "NFS", cifs: "SMB", rsync: "rsync", rclone: "rclone", none: "None" } }),
  ARCHIVE_SERVER: setup("footage", "Archive server"),
  SHARE_NAME: setup("footage", "Share"),
  SHARE_USER: setup("footage", "Archive username"),
  SHARE_PASSWORD: setup("footage", "Archive password", { secret: true }),
  SHARE_DOMAIN: setup("footage", "Domain"),
  CIFS_VERSION: setup("footage", "SMB version"),
  CIFS_NOSERVERINO: setup("footage", "Unraid SMB compatibility", { values: ON_OFF }),
  NFS_VERSION: setup("footage", "NFS version"),
  RSYNC_SERVER: setup("footage", "rsync server"),
  RSYNC_USER: setup("footage", "rsync username"),
  RSYNC_PATH: setup("footage", "rsync path"),
  RSYNC_SSH_PORT: setup("footage", "SSH port"),
  RCLONE_DRIVE: setup("footage", "rclone remote"),
  RCLONE_PATH: setup("footage", "rclone path"),
  CAM_SIZE: setup("footage", "Dashcam size", { destructive: true }),
  MUSIC_SIZE: setup("footage", "Music size", { destructive: true }),
  MUSIC_SHARE_NAME: setup("footage", "Music share"),
  LIGHTSHOW_SIZE: setup("footage", "LightShow size", { destructive: true }),
  BOOMBOX_SIZE: setup("footage", "Boombox size", { destructive: true }),
  DATA_DRIVE: setup("footage", "External data drive", { destructive: true }),
  USE_EXFAT: setup("footage", "ExFAT filesystem", { destructive: true, values: ON_OFF }),
  // run/post-archive-process.sh sources the config each time it runs.
  DRIVE_MAP_ENABLED: live("footage", "Map drives after archive", { values: ON_OFF }),
  storage_auto_repair: pref("footage", "Auto repair at boot"),
  storage_auto_force_repair: pref("footage", "Auto force fix (destructive)"),

  // The archive loop and the temperature monitor read these from the saved
  // config where they use them (refresh_saved_settings), and the Pi sets the
  // CPU governor and dirty_background_bytes when they are saved.
  ARCHIVE_RECENTCLIPS: live("footage", "Recent clips", { values: ON_OFF }),
  ARCHIVE_RECENTCLIPS_DRIVING_ONLY: live("footage", "Only Recent Clips from driving", { values: ON_OFF }),
  ARCHIVE_SAVEDCLIPS: live("footage", "Saved clips", { values: ON_OFF }),
  ARCHIVE_SENTRYCLIPS: live("footage", "Sentry clips", { values: ON_OFF }),
  ARCHIVE_TRACKMODECLIPS: live("footage", "Track Mode clips", { values: ON_OFF }),
  SNAPSHOT_INTERVAL: live("footage", "Snapshot interval"),
  ARCHIVE_DELAY: live("footage", "Archive delay"),
  DISCONNECT_USB_DURING_ARCHIVE: live("footage", "Disconnect USB during archive", { values: ON_OFF }),
  DRIVE_MAP_WHILE_AWAY: live("footage", "Map drives while away", { values: ON_OFF }),
  RSYNC_CHOWN: live("footage", "File owner on the server"),
  TEMPERATURE_WARNING: live("system", "Temperature warning"),
  TEMPERATURE_CAUTION: live("system", "Temperature caution"),
  TEMPERATURE_INTERVAL: live("system", "Temperature log interval"),
  TEMPERATURE_POSTARCHIVE: live("system", "Log temperature after each archive", { values: ON_OFF }),
  CPU_GOVERNOR: live("system", "CPU governor"),
  DIRTY_BACKGROUND_BYTES: live("system", "Dirty background bytes"),

  // ── Car ──
  // Chosen with stage("_KEEP_AWAKE_METHOD", …) alongside the keys it sets.
  _KEEP_AWAKE_METHOD: setup("car", "Keep awake while archiving", {
    derive: keepAwakeMethod,
    values: { ble: "Bluetooth", teslafi: "TeslaFi", tessie: "Tessie", webhook: "Webhook", none: "None" },
  }),
  BLE_KEEP_AWAKE_ENABLED: setup("car", "Keep awake over Bluetooth", { quiet: true }),
  TESLAFI_API_TOKEN: setup("car", "TeslaFi token", { secret: true }),
  TESSIE_API_TOKEN: setup("car", "Tessie token", { secret: true }),
  TESSIE_VIN: setup("car", "Tessie VIN"),
  KEEP_AWAKE_WEBHOOK_URL: setup("car", "Keep-awake webhook", { secret: true }),
  SENTRY_CASE: setup("car", "Sentry Mode", { values: { 1: "On, except at home", 3: "Off (periodic nudge)" } }),
  TESLA_BLE_VIN: setup("car", "Vehicle VIN", { secret: true }),
  keep_awake_webui_mode: pref("car", "While using this web app"),
  // The Pi's own switch (POST /api/system/ble-enabled) writes it.
  BLE_ENABLED: live("car", "Bluetooth car data", { values: { yes: "On", no: "Off", true: "On", false: "Off" } }),

  // ── Network & Remote Access ──
  // The Pi takes the new name when it is saved (apply_saved_hostname).
  SENTRYUSB_HOSTNAME: live("network", "Hostname"),
  // Read-only: the access point is on while AP_SSID is set.
  _AP_ENABLED: setup("network", "WiFi access point", {
    derive: (data) => (data.AP_SSID ? "true" : "false"),
    values: ON_OFF,
  }),
  AP_SSID: setup("network", "Access point name"),
  AP_PASS: setup("network", "Access point password", { secret: true }),
  AP_IP: setup("network", "Access point IP"),

  // ── Notifications ──
  NOTIFICATION_TITLE: live("notifications", "Title"),
  MOBILE_PUSH_ENABLED: live("notifications", "Sentry Connect app", { values: ON_OFF }),
  ...Object.fromEntries(PROVIDER_FIELDS.map(([key, label, secret]) => [key, live("notifications", label, secret ? { secret } : {})])),
  ...Object.fromEntries(EVENTS.map(({ key, label }) => [key, pref("notifications", label)])),

  // ── Integrations ──
  HOME_ASSISTANT_ENABLED: live("integrations", "Let Home Assistant read this Sentry USB", { values: ON_OFF }),
  HOME_ASSISTANT_CONTROL_CHARGING: live("integrations", "Home Assistant: control charging", { values: ON_OFF }),
  HOME_ASSISTANT_CONTROL_CLIMATE: live("integrations", "Home Assistant: control climate", { values: ON_OFF }),
  HOME_ASSISTANT_CONTROL_SENTRY: live("integrations", "Home Assistant: control Sentry Mode", { values: ON_OFF }),
  community_wraps_enabled: pref("integrations", "Wraps & License Plates"),
  community_chimes_enabled: pref("integrations", "Lock Chimes"),

  // ── Display & Units ──
  TEMPERATURE_UNIT: live("display", "Temperature"),
  DRIVE_MAP_UNIT: live("display", "Distance"),
  PRESSURE_UNIT: live("display", "Tire pressure"),
  TIRE_PSI_BANDS: live("display", "Tire pressure ranges"),
  SYSTEM_TEMPERATURE_UNIT: live("display", "Pi temperatures"),
  holiday_theme: pref("display", "Christmas theme"),
  new_year_theme: pref("display", "New Year theme"),
  TIME_ZONE: setup("display", "Time zone", { values: { auto: "Detect automatically" } }),

  // ── Updates ──
  REPO: live("updates", "Update source"),
  auto_install_stable_updates: pref("updates", "Install stable updates automatically"),
  auto_update_check: pref("updates", "Check after archiving"),
  update_channel: pref("updates", "Include pre-releases"),

  // ── Security & Privacy ──
  WEB_USERNAME: setup("security", "Web username", { secret: true }),
  WEB_PASSWORD: setup("security", "Web password", { secret: true }),
  analytics_opt_in: pref("security", "Device counting"),

  // ── System & Maintenance ──
  RTC_BATTERY_ENABLED: setup("system", "RTC battery", { values: ON_OFF }),
  RTC_TRICKLE_CHARGE: setup("system", "Trickle charging", { values: ON_OFF }),
  backup_location: pref("system", "Keep backups on"),
}

/**
 * A setting's entry. One that is not in the table is treated by where it
 * lives: a sentryusb.conf key (capitals) is applied by a setup run, the
 * safe reading; anything else is a live preference.
 */
export function settingMeta(key: string): SettingMeta {
  const known = SETTINGS_META[key]
  if (known) return known
  return /^_?[A-Z0-9_]+$/.test(key)
    ? { kind: "setup", area: "system", label: key }
    : { kind: "live", area: "system", label: key, pref: true }
}

export const HIDDEN_VALUE = "••••••••"

/** Temperature thresholds: the file holds thousandths of a degree ("68000"), Settings stages degrees ("68.0"). */
export const TEMPERATURE_KEYS = new Set(["TEMPERATURE_WARNING", "TEMPERATURE_CAUTION"])

/**
 * A threshold in thousandths of a degree Celsius, whichever way it is
 * written; `null` when it is not a number. A value of 1000 or more is
 * already in thousandths, as the temperature monitor reads it.
 */
export function thresholdMilli(value: string | undefined): number | null {
  const text = (value ?? "").trim()
  if (!/^-?\d+(\.\d*)?$|^-?\.\d+$/.test(text)) return null
  const number = parseFloat(text)
  return Math.abs(number) >= 1000 ? Math.round(number) : Math.round(number * 1000)
}

/** A stored value as the pending-changes list shows it. */
export function displayValue(key: string, value: string | undefined): string {
  const meta = settingMeta(key)
  if (value === undefined || value === "") return "empty"
  if (meta.secret) return HIDDEN_VALUE
  if (TEMPERATURE_KEYS.has(key)) {
    const milli = thresholdMilli(value)
    if (milli !== null) return `${(milli / 1000).toFixed(1)} °C`
  }
  if (SIZE_FIELDS.has(key)) {
    // "128" and "128G" are one size; the file holds megabytes as "512M".
    const size = /^(\d+)\s*([gm]?)$/i.exec(value.trim())
    if (size) return `${size[1]} ${size[2].toLowerCase() === "m" ? "MB" : "GB"}`
  }
  return meta.values?.[value] ?? value
}
