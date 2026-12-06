import { homeAssistantEnabled } from "@/lib/setup/homeAssistant"
import { requiredByProvider } from "@/lib/setup/notificationFields"
import type { SetupFormData } from "@/lib/setup/types"
import { keepAwakeMethod } from "@/lib/setup/validation"
import type { AreaId } from "./areas"
import type { PrefValue } from "./configDraft"
import { SETTINGS_META } from "./meta"
import { EVENTS, eventOn } from "./notifyEvents"

/** What the one-line summaries under the area names are made from. */
export interface SummaryInput {
  /** The settings on the Pi (not the draft). */
  config: SetupFormData
  prefs: Record<string, PrefValue>
  /** The parts of `GET /api/status` the summaries use. */
  status: {
    total_space?: string
    free_space?: string
    uptime?: string
    cpu_temp?: string
    sbc_model?: string
    wifi_ssid?: string
    wifi_adapters?: { connected: boolean; band?: string | null; signal_dbm?: number | null }[]
    ether_speed?: string
  } | null
  version: string | null
  updateAvailable: boolean
  units: { tempF: boolean; systemTempF: boolean; km: boolean; pressureBar: boolean }
}

const PROVIDER_NAMES: Record<string, string> = {
  PUSHOVER_ENABLED: "Pushover", GOTIFY_ENABLED: "Gotify", DISCORD_ENABLED: "Discord", TELEGRAM_ENABLED: "Telegram",
  IFTTT_ENABLED: "IFTTT", SLACK_ENABLED: "Slack", SIGNAL_ENABLED: "Signal", MATRIX_ENABLED: "Matrix",
  SNS_ENABLED: "AWS SNS", WEBHOOK_ENABLED: "Webhook", NTFY_ENABLED: "ntfy",
}

function join(parts: (string | null | undefined | false)[]): string {
  return parts.filter(Boolean).join(" · ")
}

function footage({ config, status }: SummaryInput): string {
  const system = config.ARCHIVE_SYSTEM || "none"
  const archive = system === "nfs" ? `NFS ${config.NFS_VERSION?.trim() || "3"}`
    : system === "none" ? "No archive"
      : SETTINGS_META.ARCHIVE_SYSTEM.values?.[system] ?? system
  const total = parseInt(status?.total_space ?? "")
  const free = parseInt(status?.free_space ?? "")
  const used = total > 0 && free >= 0 ? `${Math.round(((total - free) / total) * 100)}% full` : null
  return join([archive, used])
}

function car({ config }: SummaryInput): string {
  const method = keepAwakeMethod(config)
  return method === "none" ? "Keep awake off" : `Keep awake: ${SETTINGS_META._KEEP_AWAKE_METHOD.values?.[method] ?? method}`
}

function network({ status }: SummaryInput): string {
  if (!status) return ""
  const adapter = status.wifi_adapters?.find((candidate) => candidate.connected)
  if (adapter) {
    return ["Wi-Fi", [adapter.band, adapter.signal_dbm != null ? `${adapter.signal_dbm} dBm` : null].filter(Boolean).join(", ")]
      .filter(Boolean).join(" ")
  }
  if (!status.wifi_adapters && status.wifi_ssid) return "Wi-Fi"
  if (status.ether_speed && status.ether_speed !== "Unknown!") return "Ethernet"
  return "Not connected"
}

function notifications({ config, prefs }: SummaryInput): string {
  const on = [
    config.MOBILE_PUSH_ENABLED === "true" && "Mobile push",
    ...Object.entries(requiredByProvider)
      .filter(([, fields]) => fields.every((field) => (config[field] ?? "").trim() !== ""))
      .map(([enableKey]) => PROVIDER_NAMES[enableKey]),
  ].filter(Boolean)
  if (!on.length) return "Off"
  const events = EVENTS.filter(({ key }) => eventOn(prefs[key])).length
  return join([on.join(", "), `${events} of ${EVENTS.length} events`])
}

function display({ units }: SummaryInput): string {
  return join([units.tempF ? "°F" : "°C", units.km ? "km" : "mi", units.pressureBar ? "bar" : "psi"])
}

function updates({ version, updateAvailable }: SummaryInput): string {
  if (!version || version === "unknown") return updateAvailable ? "Update available" : ""
  const shown = /^\d/.test(version) ? `v${version}` : version
  // A version ending in "d" is a developer build.
  return join([shown, /\dd$/.test(version) ? "developer build" : updateAvailable ? "update available" : "up to date"])
}

function security({ config, prefs }: SummaryInput): string {
  return join([
    config.WEB_USERNAME ? "Web login on" : "No web login",
    `device counting ${prefs.analytics_opt_in === true ? "on" : "off"}`,
  ])
}

function system({ status, units }: SummaryInput): string {
  if (!status) return ""
  const model = /Raspberry Pi (\w+)/.exec(status.sbc_model ?? "")
  const seconds = parseFloat(status.uptime ?? "")
  const hours = seconds / 3600
  const up = !Number.isFinite(seconds) ? null
    : hours >= 48 ? `up ${Math.floor(hours / 24)} d`
      : hours >= 1 ? `up ${Math.floor(hours)} h`
        : `up ${Math.floor(seconds / 60)} min`
  const milli = parseInt(status.cpu_temp ?? "")
  const celsius = milli / 1000
  const temp = !Number.isFinite(milli) ? null
    : units.systemTempF ? `${Math.round((celsius * 9) / 5 + 32)} °F` : `${Math.round(celsius)} °C`
  return join([model ? `Pi ${model[1]}` : status.sbc_model, up, temp])
}

/** The one-line summary under each area's name. Empty until its data has loaded. */
export function areaSummaries(input: SummaryInput): Record<AreaId, string> {
  return {
    footage: footage(input),
    car: car(input),
    network: network(input),
    notifications: notifications(input),
    integrations: homeAssistantEnabled(input.config) ? "Home Assistant on" : "Home Assistant off",
    display: display(input),
    updates: updates(input),
    security: security(input),
    system: system(input),
  }
}
