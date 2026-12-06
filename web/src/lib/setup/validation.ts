import { rsyncSshPortError } from "./rsyncPort"
import type { SetupFormData } from "./types"

export function networkError(data: SetupFormData): string | null {
  if (data.AP_SSID && (data.AP_PASS ?? "").length < 8)
    return "WiFi Access Point password must be at least 8 characters."
  return null
}

export function storageError(data: SetupFormData): string | null {
  // CAM_SIZE = 0 silently disables the dashcam drive — which is the entire
  // point of this device — and downstream phases happily proceed against
  // an empty cam disk image, leaving the user with a "complete" install
  // that does nothing. Treat it as a hard error so the user sees the
  // mistake before kicking off setup.
  const cam = parseFloat(data.CAM_SIZE ?? "0")
  if (!Number.isFinite(cam) || cam <= 0) {
    return "Dashcam drive size must be greater than 0 GB."
  }
  return null
}

export function archiveError(data: SetupFormData): string | null {
  const system = data.ARCHIVE_SYSTEM ?? "cifs"
  if (system === "none") return null
  if (system === "cifs") {
    if (!data.ARCHIVE_SERVER?.trim()) return "Archive Server is required."
    if (!data.SHARE_NAME?.trim()) return "Share Name is required."
    if (!data.SHARE_USER?.trim()) return "Username is required."
    if (!data.SHARE_PASSWORD?.trim()) return "Password is required."
  } else if (system === "rsync") {
    if (!data.RSYNC_SERVER?.trim()) return "Server is required."
    if (!data.RSYNC_USER?.trim()) return "Username is required."
    if (!data.RSYNC_PATH?.trim()) return "Remote Path is required."
    // Optional field, but a garbage value reaches the config and breaks
    // every archive cycle. The setup runner rejects it server-side too.
    const portError = rsyncSshPortError(data.RSYNC_SSH_PORT)
    if (portError) return portError
  } else if (system === "rclone") {
    if (!data.RCLONE_DRIVE?.trim()) return "Remote Name is required."
    if (!data.RCLONE_PATH?.trim()) return "Remote Path is required."
    // archiveloop's connectivity probe pings $ARCHIVE_SERVER. For rclone
    // the remote name (RCLONE_DRIVE) isn't a hostname, so the wizard
    // collects an explicit IP/hostname here. Without it the loop sits
    // forever on "Waiting for archive to be reachable..." — same trap
    // rsync hit before ARCHIVE_SERVER was backfilled server-side.
    if (!data.ARCHIVE_SERVER?.trim()) return "Archive Server (for connectivity check) is required for rclone."
  } else if (system === "nfs") {
    if (!data.ARCHIVE_SERVER?.trim()) return "NFS Server is required."
    if (!data.SHARE_NAME?.trim()) return "Export Path is required."
    // Only a hand-edited or imported config can hold another value; the
    // setup runner rejects it server-side too.
    const version = data.NFS_VERSION?.trim()
    if (version && version !== "3" && version !== "4.1") return "NFS Version must be 3 or 4.1."
  }
  return null
}

export type KeepAwakeMethod = "ble" | "teslafi" | "tessie" | "webhook" | "none"

/**
 * The keep-awake method the settings describe. `_KEEP_AWAKE_METHOD` is the
 * choice made in this editing session; without it the method is read from
 * the saved keys. A bare VIN means BLE-for-telemetry only, not
 * BLE-for-keep-awake, so "ble" needs the explicit flag too.
 */
export function keepAwakeMethod(data: SetupFormData): string {
  return data._KEEP_AWAKE_METHOD
    || (data.TESLA_BLE_VIN && data.BLE_KEEP_AWAKE_ENABLED === "yes" ? "ble"
      : data.TESLAFI_API_TOKEN ? "teslafi"
        : data.TESSIE_API_TOKEN ? "tessie"
          : data.KEEP_AWAKE_WEBHOOK_URL ? "webhook"
            : "none")
}

export function keepAwakeError(data: SetupFormData): string | null {
  // Must mirror the inference in KeepAwakeStep.tsx.
  const method = keepAwakeMethod(data)
  if (method === "none") return null
  if (method === "ble" && !data.TESLA_BLE_VIN?.trim()) return "Vehicle VIN is required for Bluetooth LE."
  if (method === "teslafi" && !data.TESLAFI_API_TOKEN?.trim()) return "TeslaFi API Token is required."
  if (method === "tessie" && !data.TESSIE_API_TOKEN?.trim()) return "Tessie API Token is required."
  if (method === "tessie" && !data.TESSIE_VIN?.trim()) return "Vehicle VIN is required for Tessie."
  if (method === "webhook") {
    const url = data.KEEP_AWAKE_WEBHOOK_URL?.trim() ?? ""
    if (!url) return "Webhook URL is required."
    // Schemeless URLs ("homeassistant.local/api/webhook/foo") get curl-
    // interpreted as a file path at runtime, then the keep-awake job
    // silently does nothing. Catch it before the user submits.
    if (!/^https?:\/\//i.test(url)) return "Webhook URL must start with http:// or https://."
  }
  if (!data.SENTRY_CASE) return "Sentry Mode behavior must be selected."
  return null
}

export function notificationsError(data: SetupFormData): string | null {
  // Notifications no longer use a per-provider checkbox — a provider is
  // considered "enabled" when any of its required fields has content.
  // Flag partial fills so a Telegram chat ID without a bot token still
  // surfaces as an error.
  const requiredPerProvider: [string, string[]][] = [
    ["Pushover", ["PUSHOVER_USER_KEY", "PUSHOVER_APP_KEY"]],
    ["Gotify", ["GOTIFY_DOMAIN", "GOTIFY_APP_TOKEN"]],
    ["Discord", ["DISCORD_WEBHOOK_URL"]],
    ["Telegram", ["TELEGRAM_CHAT_ID", "TELEGRAM_BOT_TOKEN"]],
    ["IFTTT", ["IFTTT_EVENT_NAME", "IFTTT_KEY"]],
    ["Slack", ["SLACK_WEBHOOK_URL"]],
    ["Signal", ["SIGNAL_URL", "SIGNAL_FROM_NUM", "SIGNAL_TO_NUM"]],
    ["Matrix", ["MATRIX_SERVER_URL", "MATRIX_USERNAME", "MATRIX_PASSWORD", "MATRIX_ROOM"]],
    ["AWS SNS", ["AWS_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SNS_TOPIC_ARN"]],
    ["Webhook", ["WEBHOOK_URL"]],
  ]
  for (const [label, fields] of requiredPerProvider) {
    const hasAny = fields.some((f) => (data[f] ?? "").trim() !== "")
    const hasAll = fields.every((f) => (data[f] ?? "").trim() !== "")
    if (hasAny && !hasAll) return `Complete all required fields for ${label}.`
  }
  return null
}

export function securityError(data: SetupFormData): string | null {
  // Both fields must be set together, or both must be empty (auth disabled).
  // Filling only one silently breaks login — username-only enables the auth
  // gate but leaves the user unable to authenticate; password-only is
  // ignored entirely because the backend keys auth on having a username.
  // Validate both directions so the user can't escape the Security step
  // in a half-configured state that locks them out post-setup.
  const u = data.WEB_USERNAME?.trim() ?? ""
  const p = data.WEB_PASSWORD?.trim() ?? ""
  if (u && !p) return "Web Password is required when a Web Username is set."
  if (p && !u) return "Web Username is required when a Web Password is set."
  return null
}

/** The wizard's step gate. Indices follow the wizard's step order. */
export function getStepError(stepIdx: number, data: SetupFormData, setupAlreadyFinished: boolean, setupStatusKnown: boolean): string | null {
  // Indices shifted by +1 from the original because the Privacy step was
  // inserted at index 1 (between Welcome and Network).
  switch (stepIdx) {
    case 1:
      if (!setupStatusKnown) return "Confirming this device's setup status…"
      if (data._analytics_saving === "true") return "Saving your privacy choice…"
      return !setupAlreadyFinished && data._analytics_ready !== "true"
        ? "Load your privacy settings to continue."
        : null
    case 2: return networkError(data)
    case 3: return storageError(data)
    // case 4 is the Community step — no validation needed (both can be unchecked)
    case 5: return archiveError(data)
    case 6: return keepAwakeError(data)
    case 7: return notificationsError(data)
    case 8: return securityError(data)
    default: return null
  }
}

/**
 * Every settings error at once, in the wizard's step order and wording, for
 * a screen that edits all of them together.
 */
export function configErrors(data: SetupFormData): string[] {
  return [networkError, storageError, archiveError, keepAwakeError, notificationsError, securityError]
    .map((check) => check(data))
    .filter((error): error is string => error !== null)
}
