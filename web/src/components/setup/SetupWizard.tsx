import { useState, useCallback, useEffect, useRef } from "react"
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ErrorIcon,
  ProgressActivityIcon,
  WarningIcon,
} from "@/components/icons"
import { cn } from "@/lib/utils"
import { createFinalRebootWatch } from "@/lib/finalReboot"
import { SelectMenu } from "@/components/ui/SelectMenu"
import { DialogLayer } from "@/components/ui/Modal"
import { SetupProgress } from "./SetupProgress"
import { WelcomeStep } from "./steps/WelcomeStep"
import { PrivacyStep } from "./steps/PrivacyStep"
import { NetworkStep } from "./steps/NetworkStep"
import { StorageStep } from "./steps/StorageStep"
import { CommunityStep } from "./steps/CommunityStep"
import { ArchiveStep } from "./steps/ArchiveStep"
import { rsyncSshPortError } from "./rsyncPort"
import { KeepAwakeStep } from "./steps/KeepAwakeStep"
import { NotificationsStep } from "./steps/NotificationsStep"
import { SecurityStep } from "./steps/SecurityStep"
import { HOME_ASSISTANT_SETTING, homeAssistantEnabled } from "./homeAssistant"
import { AdvancedStep } from "./steps/AdvancedStep"
import { ReviewStep } from "./steps/ReviewStep"

export interface SetupFormData {
  [key: string]: string
}

interface StepDef {
  id: string
  title: string
  component: React.ComponentType<StepProps>
}

export interface StepProps {
  data: SetupFormData
  onChange: (key: string, value: string) => void
  onBatchChange: (updates: Record<string, string>) => void
  setupAlreadyFinished: boolean
  setupStatusKnown?: boolean
  registerBeforeContinue?: (callback: (() => Promise<boolean>) | null) => void
}

function networkError(data: SetupFormData): string | null {
  if (data.AP_SSID && (data.AP_PASS ?? "").length < 8)
    return "WiFi Access Point password must be at least 8 characters."
  return null
}

function storageError(data: SetupFormData): string | null {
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

function archiveError(data: SetupFormData): string | null {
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

function keepAwakeError(data: SetupFormData): string | null {
  // Must mirror the inference in KeepAwakeStep.tsx — a bare VIN means
  // BLE-for-telemetry only, not BLE-for-keep-awake. Only treat it as
  // "ble" keep-awake when the explicit flag is set.
  const method = data._KEEP_AWAKE_METHOD
    || (data.TESLA_BLE_VIN && data.BLE_KEEP_AWAKE_ENABLED === "yes" ? "ble"
      : data.TESLAFI_API_TOKEN ? "teslafi"
        : data.TESSIE_API_TOKEN ? "tessie"
          : data.KEEP_AWAKE_WEBHOOK_URL ? "webhook"
            : "none")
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

function notificationsError(data: SetupFormData): string | null {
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

function securityError(data: SetupFormData): string | null {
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

function getStepError(stepIdx: number, data: SetupFormData, setupAlreadyFinished: boolean, setupStatusKnown: boolean): string | null {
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

// ── Destructive change detection ──
// These settings cause data loss when changed because the underlying disk
// images must be deleted and recreated with the new size/filesystem. The
// backingfiles partition itself is preserved across config-only re-runs
// (the partition wipe used to fire on missing fstab entries — fixed in
// crates/setup/src/partition.rs setup_data_drive). Snapshots also
// survive size changes (fixed in disk_images.rs — was being wiped on
// every CAM_SIZE change).
const DESTRUCTIVE_SIZE_KEYS: Record<string, string> = {
  CAM_SIZE: "Dashcam drive (live clips inside)",
  MUSIC_SIZE: "Music drive",
  LIGHTSHOW_SIZE: "Lightshow drive",
  BOOMBOX_SIZE: "Boombox drive",
}

interface DestructiveChange {
  key: string
  label: string
  reason: string
}

function normalizeSizeValue(val: string | undefined): string {
  if (!val) return "0"
  return val.replace(/G$/i, "").trim() || "0"
}

function detectDestructiveChanges(
  current: SetupFormData,
  original: SetupFormData | undefined,
): DestructiveChange[] {
  // No original config = first-time setup, nothing to lose
  if (!original) return []

  const changes: DestructiveChange[] = []

  // Check if DATA_DRIVE changed — this points setup at a different external
  // disk, formatting the new one. The OLD drive is left untouched (the Rust
  // setup_data_drive refuses to proceed if the old drive is still attached
  // with the SentryUSB labels, prompting the user to disconnect it first
  // so we never overwrite their old data). Treat as the loudest possible
  // warning since the user is asking to format a different physical disk.
  const oldDataDrive = (original.DATA_DRIVE ?? "").trim()
  const newDataDrive = (current.DATA_DRIVE ?? "").trim()
  if (oldDataDrive && newDataDrive && oldDataDrive !== newDataDrive) {
    changes.push({
      key: "DATA_DRIVE",
      label: `External data drive: ${newDataDrive}`,
      reason:
        `DATA_DRIVE changed from ${oldDataDrive} to ${newDataDrive}. ` +
        `The new drive will be formatted (everything currently on it will be lost). ` +
        `Your old drive (${oldDataDrive}) will be left untouched and unmounted — ` +
        `disconnect it before re-running setup if it's still plugged in.`,
    })
  }

  // Check if filesystem type changed — this forces ALL drives to be recreated
  const exfatChanged = (current.USE_EXFAT ?? "true") !== (original.USE_EXFAT ?? "true")
  if (exfatChanged) {
    const from = original.USE_EXFAT === "true" ? "exFAT" : "FAT32"
    const to = current.USE_EXFAT === "true" ? "exFAT" : "FAT32"
    changes.push({
      key: "USE_EXFAT",
      label: "All drives",
      reason: `Filesystem type changed from ${from} to ${to} — all drive images will be recreated. Snapshots in /backingfiles/snapshots are not affected.`,
    })
    // When exFAT changes, all drives are affected so we don't need to list individual size changes
    return changes
  }

  // Check individual size changes
  for (const [key, label] of Object.entries(DESTRUCTIVE_SIZE_KEYS)) {
    const newVal = normalizeSizeValue(current[key])
    const oldVal = normalizeSizeValue(original[key])
    if (newVal !== oldVal) {
      // Size-change recreates that drive's image only. Sibling drives
      // and the snapshots directory are preserved (FAT32/exFAT have no
      // reliable Linux-side resize tool, so the affected image itself
      // gets a fresh mkfs — same as teslausb has always done).
      const reason =
        key === "CAM_SIZE"
          ? `CAM_SIZE changed from ${oldVal || "0"}G to ${newVal}G. Live clips currently inside the dashcam drive will be lost. Snapshots (in /backingfiles/snapshots) and other drives are not affected.`
          : `Size changed from ${oldVal || "0"}G to ${newVal}G — only this drive's image will be recreated. Other drives and snapshots are not affected.`
      changes.push({ key, label, reason })
    }
  }

  return changes
}

const steps: StepDef[] = [
  { id: "welcome", title: "Welcome", component: WelcomeStep },
  // Privacy disclosure runs right after Welcome so the user sees what's
  // sent before anything outbound happens during setup (Art. 13 timing).
  { id: "privacy", title: "Privacy", component: PrivacyStep },
  { id: "network", title: "Network", component: NetworkStep },
  { id: "storage", title: "Storage", component: StorageStep },
  { id: "community", title: "Community", component: CommunityStep },
  { id: "archive", title: "Archive", component: ArchiveStep },
  { id: "keepawake", title: "Keep Awake", component: KeepAwakeStep },
  { id: "notifications", title: "Notifications", component: NotificationsStep },
  { id: "security", title: "Security", component: SecurityStep },
  { id: "advanced", title: "Advanced", component: AdvancedStep },
  { id: "review", title: "Review", component: ReviewStep },
]

interface SetupWizardProps {
  initialData?: SetupFormData
  initialStepId?: string
  onClose: () => void
}

type SetupPhase = "wizard" | "applying" | "running" | "rebooting" | "finalizing" | "complete" | "error"

export function SetupWizard({ initialData, initialStepId, onClose }: SetupWizardProps) {
  const [currentStep, setCurrentStep] = useState(() => {
    const requested = steps.findIndex((step) => step.id === initialStepId)
    return requested >= 0 ? requested : 0
  })
  // Defaults for fields that appear pre-selected in the UI but may not exist
  // in the config file yet. Without this, untouched defaults never get saved.
  const defaults: SetupFormData = {
    CAM_SIZE: "40",
    ARCHIVE_SYSTEM: "cifs",
    TEMPERATURE_UNIT: "C",
    ARCHIVE_SAVEDCLIPS: "true",
    ARCHIVE_SENTRYCLIPS: "true",
    ARCHIVE_RECENTCLIPS: "true",
    ARCHIVE_RECENTCLIPS_DRIVING_ONLY: "false",
    ARCHIVE_TRACKMODECLIPS: "true",
    DRIVE_MAP_ENABLED: "true",
    DRIVE_MAP_WHILE_AWAY: "true",
    DRIVE_MAP_UNIT: "mi",
    TEMPERATURE_POSTARCHIVE: "true",
    USE_EXFAT: "true",
    RTC_BATTERY_ENABLED: "false",
    RTC_TRICKLE_CHARGE: "false",
    // On unless the config turns it off, as the Pi reads it.
    [HOME_ASSISTANT_SETTING]: "true",
  }
  const [formData, setFormData] = useState<SetupFormData>({ ...defaults, ...(initialData ?? {}) })
  // Mirror formData into a ref so handleApply can read the latest value
  // after forcing a blur on the active input — the blur-triggered
  // onChange schedules a setState, and the ref is updated post-render
  // so we can read the committed value before kicking off doApply.
  const formDataRef = useRef<SetupFormData>(formData)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [phase, setPhase] = useState<SetupPhase>("wizard")
  const [setupMessage, setSetupMessage] = useState("")
  // Device IP captured while the server is reachable, offered as a fallback
  // URL when sentryusb.local stops resolving across mid-setup reboots (mDNS
  // can be slow to re-announce and some networks/browsers cache the failure).
  // Kept in sessionStorage so it survives a page reload while the device is
  // down.
  const [deviceIp, setDeviceIp] = useState<string | null>(
    () => sessionStorage.getItem("sentryusb_device_ip"),
  )
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  // Boot ID when setup reported finished; the final reboot changes it.
  const finalBootIdRef = useRef<string | undefined>(undefined)
  // Snapshot of the config as it was when the wizard opened (for detecting destructive changes)
  const originalDataRef = useRef<SetupFormData | undefined>(initialData)
  const [destructiveWarning, setDestructiveWarning] = useState<DestructiveChange[] | null>(null)
  // Tracks whether the user restored from a backup (affects warning dialog wording)
  const [isRestoreFlow, setIsRestoreFlow] = useState(false)
  // True when SENTRYUSB_SETUP_FINISHED exists on disk — i.e. the user is
  // re-running the wizard against an already-set-up system. Used to
  // (a) show a green "data preserved" banner when no destructive change
  // is staged, and (b) phrase apply-time copy as a re-configuration
  // rather than a fresh install.
  const [setupAlreadyFinished, setSetupAlreadyFinished] = useState(false)
  const [setupStatusKnown, setSetupStatusKnown] = useState(false)
  const [setupStatusError, setSetupStatusError] = useState<string | null>(null)
  const [setupStatusReload, setSetupStatusReload] = useState(0)
  const [privacyReviewed, setPrivacyReviewed] = useState(false)
  const [navigating, setNavigating] = useState(false)
  const navigationPending = useRef(false)
  const beforeContinue = useRef<(() => Promise<boolean>) | null>(null)
  const registerBeforeContinue = useCallback((callback: (() => Promise<boolean>) | null) => {
    beforeContinue.current = callback
  }, [])
  // Pre-flight space check: when the user proposes drive sizes that
  // exceed available backingfiles space, the server returns the gap
  // and we surface it inline (with a deep-link to the snapshot UI)
  // instead of letting the apply call wedge mid-setup with the same
  // bail!. Null means "no current rejection".
  const [spaceRejection, setSpaceRejection] = useState<string | null>(null)

  // Keep formDataRef in sync with formData on every render. Load-bearing:
  // handleApply blurs the active input, waits a frame for the onChange
  // setState to commit, then reads this ref — so "edit size field, click
  // Apply without tabbing out" still applies the typed value. Do not move
  // this into an effect without testing that flow.
  // eslint-disable-next-line react-hooks/refs
  formDataRef.current = formData

  const handleChange = useCallback((key: string, value: string) => {
    setFormData((prev) => ({ ...prev, [key]: value }))
    if (key === "_analytics_choice" && (value === "true" || value === "false")) setSaveError(null)
    if (key === "_analytics_draft" && value !== "") setPrivacyReviewed(false)
  }, [])

  const handleBatchChange = useCallback((updates: Record<string, string>) => {
    setFormData((prev) => ({ ...prev, ...updates }))
    // When restoring from a backup, update the baseline so destructive change
    // detection compares against the backup values (not the fresh SD card defaults).
    // The WelcomeStep sets _restore_baseline when a backup restore completes.
    if (updates._restore_baseline === "true") {
      const baseline = { ...updates }
      delete baseline._restore_baseline
      originalDataRef.current = { ...(originalDataRef.current ?? {}), ...baseline }
      setIsRestoreFlow(true)
    }
  }, [])

  // Detect whether the user is re-running the wizard against an already-
  // completed setup. The Rust backend writes SENTRYUSB_SETUP_FINISHED at
  // the end of a successful run; /api/setup/status surfaces the marker.
  // Knowing this lets us show a clear "data preserved" banner so a user
  // who's just changing ARCHIVE_SERVER doesn't worry that hitting Apply
  // will format anything (it won't, after the partition.rs idempotency
  // fix and the runner's already_finished guard).
  useEffect(() => {
    const controller = new AbortController()
    let cancelled = false
    const timeout = setTimeout(() => controller.abort(), 10_000)
    fetch("/api/setup/status", { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error("Setup status unavailable")
        const data = await response.json()
        if (typeof data?.setup_finished !== "boolean") throw new Error("Invalid setup status")
        if (controller.signal.aborted) return
        setSetupAlreadyFinished(data.setup_finished)
        setSetupStatusKnown(true)
        setSetupStatusError(null)
      })
      .catch(() => { if (!cancelled) setSetupStatusError("Couldn't confirm this device's setup status.") })
      .finally(() => clearTimeout(timeout))
    return () => { cancelled = true; clearTimeout(timeout); controller.abort() }
  }, [setupStatusReload])

  // Hydrate Community Features prefs from the preference store on mount.
  // initialData (passed by callers) only carries sentryusb.conf keys, so the
  // pref-store-backed _community_* keys must be loaded separately. Caller-
  // supplied values in initialData (e.g., from the Settings Wraps toggle)
  // take precedence and are not overwritten here.
  useEffect(() => {
    let cancelled = false
    Promise.all([
      fetch("/api/config/preference?key=community_wraps_enabled").then((r) => r.json()).catch(() => null),
      fetch("/api/config/preference?key=community_chimes_enabled").then((r) => r.json()).catch(() => null),
    ]).then(([wraps, chimes]) => {
      if (cancelled) return
      const updates: Record<string, string> = {}
      if (wraps && wraps.value !== null && wraps.value !== undefined) {
        updates._community_wraps_enabled = wraps.value === "disabled" ? "false" : "true"
      }
      if (chimes && chimes.value !== null && chimes.value !== undefined) {
        updates._community_chimes_enabled = chimes.value === "disabled" ? "false" : "true"
      }
      if (Object.keys(updates).length === 0) return
      setFormData((prev) => {
        const next = { ...prev }
        for (const [k, v] of Object.entries(updates)) {
          if (next[k] === undefined) next[k] = v
        }
        return next
      })
    })
    return () => { cancelled = true }
  }, [])

  // Capture the device IP whenever the server is reachable so the reboot
  // waits can suggest it as a fallback URL. Refresh on entering "running"
  // in case the address changed since mount.
  useEffect(() => {
    if (phase !== "wizard" && phase !== "running") return
    let cancelled = false
    fetch("/api/status")
      .then((r) => r.json())
      .then((data) => {
        if (cancelled) return
        const ip = data?.wifi_ip || data?.ether_ip
        if (ip) {
          setDeviceIp(ip)
          sessionStorage.setItem("sentryusb_device_ip", ip)
        }
      })
      .catch(() => { /* device unreachable — keep any cached IP */ })
    return () => { cancelled = true }
  }, [phase])

  // Poll setup status while running
  useEffect(() => {
    if (phase !== "running" && phase !== "rebooting") return
    pollRef.current = setInterval(async () => {
      try {
        const res = await fetch("/api/setup/status")
        const data = await res.json()
        if (data.error) {
          // Setup stopped on an error (e.g. a config validation bail).
          // Surface it from the polled status — don't mistake the
          // stopped-not-running state for a mid-flow reboot.
          setPhase("error")
          setSetupMessage(data.error.message || "Setup failed. Check the log below.")
          if (pollRef.current) clearInterval(pollRef.current)
        } else if (data.setup_finished) {
          finalBootIdRef.current = data.boot_id
          // Setup scripts are done — the Pi will do a final reboot.
          // Transition to "finalizing" which keeps the spinner and
          // waits for the server to come back before showing dashboard.
          setPhase("finalizing")
          setSetupMessage("Sentry USB has finished setting up. The device is now rebooting one last time...")
          if (pollRef.current) clearInterval(pollRef.current)
        } else if (data.setup_running && phase === "rebooting") {
          // Server is back and setup is still going — restore the live
          // progress view. Recovers from transient blips (service restart,
          // heavy I/O) that would otherwise leave the UI stuck in "rebooting".
          setPhase("running")
          setSetupMessage("Setup is running. The device will reboot several times during this process — this is normal.")
        } else if (!data.setup_running && phase === "running") {
          setPhase("rebooting")
          setSetupMessage("System is rebooting to continue setup. This page will reconnect automatically.")
        }
      } catch {
        // Server unreachable — likely rebooting, which is expected
        if (phase !== "rebooting") {
          setPhase("rebooting")
          setSetupMessage("Waiting for device to come back online after reboot...")
        }
      }
    }, 3000)
    return () => { if (pollRef.current) clearInterval(pollRef.current) }
  }, [phase])

  // Poll during finalizing until the Pi is back from its final reboot. The
  // first poll can still succeed while the Pi is shutting down (exec reboot
  // takes a few seconds to kill the server), so only a new boot counts.
  useEffect(() => {
    if (phase !== "finalizing") return
    const rebooted = createFinalRebootWatch({ bootIdBefore: finalBootIdRef.current })
    let done = false
    const check = async () => {
      if (done || !(await rebooted()) || done) return
      done = true
      clearInterval(poll)
      setPhase("complete")
      setSetupMessage("Setup completed successfully! Your device is ready.")
    }
    const poll = setInterval(check, 3000)
    check()
    return () => { done = true; clearInterval(poll) }
  }, [phase])

  // Also listen to WebSocket for real-time updates (auto-reconnect on drop)
  useEffect(() => {
    if (phase !== "running" && phase !== "applying" && phase !== "rebooting") return
    let ws: WebSocket | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let backoff = 2000
    let cancelled = false

    function connect() {
      if (cancelled) return
      try {
        const protocol = window.location.protocol === "https:" ? "wss:" : "ws:"
        ws = new WebSocket(`${protocol}//${window.location.host}/api/ws`)
        ws.onopen = () => { backoff = 2000 }
        ws.onmessage = (event) => {
          try {
            const msg = JSON.parse(event.data)
            if (msg.type === "setup_status") {
              const d = msg.data
              if (d.status === "running") {
                setPhase("running")
                setSetupMessage("Running setup... This may take several minutes.")
              } else if (d.status === "complete") {
                setPhase("finalizing")
                setSetupMessage("Sentry USB has finished setting up. The device is now rebooting one last time...")
              } else if (d.status === "rebooting") {
                setPhase("rebooting")
                setSetupMessage(d.message || "System is rebooting to continue setup...")
              } else if (d.status === "error") {
                setPhase("error")
                setSetupMessage(d.error || "Setup failed. Check logs for details.")
              }
            }
          } catch { /* ignore parse errors */ }
        }
        ws.onclose = () => {
          if (cancelled) return
          reconnectTimer = setTimeout(() => {
            backoff = Math.min(backoff * 1.5, 15000)
            connect()
          }, backoff)
        }
      } catch { /* ws not available */ }
    }

    connect()
    return () => {
      cancelled = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      ws?.close()
    }
  }, [phase])

  const StepComponent = steps[currentStep].component
  const currentStepError = getStepError(currentStep, formData, setupAlreadyFinished, setupStatusKnown)

  // Core apply logic — sends the given data to the server and triggers setup.
  async function doApply(dataToSave: SetupFormData) {
    setSaving(true)
    setSaveError(null)
    setSpaceRejection(null)
    try {
      const sizeFields = new Set(["CAM_SIZE", "MUSIC_SIZE", "LIGHTSHOW_SIZE", "BOOMBOX_SIZE", "INCREASE_ROOT_SIZE"])
      const configData: Record<string, string> = Object.fromEntries(
        Object.entries(dataToSave)
          .filter(([k, v]) => !k.startsWith("_") && v !== "")
          .map(([k, v]) => {
            if (sizeFields.has(k) && /^\d+$/.test(v)) {
              // Safety net: if the user clicks Apply before SizeInput's
              // onBlur committed a unit suffix, fall back to G — matches
              // the dehumanize() behavior in disk_images.rs and the
              // sentryusb.conf.sample default neighborhood.
              return [k, v + "G"]
            }
            if ((k === "TEMPERATURE_WARNING" || k === "TEMPERATURE_CAUTION") && v && !v.includes("000")) {
              const num = parseFloat(v)
              if (!isNaN(num)) return [k, String(Math.round(num * 1000))]
            }
            return [k, v]
          })
      )

      // Project notification field content → *_ENABLED at apply time so
      // checkboxes don't drift from the actual filled-in fields. Dropping
      // this in *_ENABLED form keeps the backend contract unchanged.
      const notificationEnableMap: Record<string, string[]> = {
        PUSHOVER_ENABLED: ["PUSHOVER_USER_KEY", "PUSHOVER_APP_KEY"],
        GOTIFY_ENABLED: ["GOTIFY_DOMAIN", "GOTIFY_APP_TOKEN"],
        DISCORD_ENABLED: ["DISCORD_WEBHOOK_URL"],
        TELEGRAM_ENABLED: ["TELEGRAM_CHAT_ID", "TELEGRAM_BOT_TOKEN"],
        IFTTT_ENABLED: ["IFTTT_EVENT_NAME", "IFTTT_KEY"],
        SLACK_ENABLED: ["SLACK_WEBHOOK_URL"],
        SIGNAL_ENABLED: ["SIGNAL_URL", "SIGNAL_FROM_NUM", "SIGNAL_TO_NUM"],
        MATRIX_ENABLED: ["MATRIX_SERVER_URL", "MATRIX_USERNAME", "MATRIX_PASSWORD", "MATRIX_ROOM"],
        SNS_ENABLED: ["AWS_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SNS_TOPIC_ARN"],
        WEBHOOK_ENABLED: ["WEBHOOK_URL"],
        NTFY_ENABLED: ["NTFY_URL"],
      }
      for (const [enableField, fields] of Object.entries(notificationEnableMap)) {
        configData[enableField] = fields.some((k) => (dataToSave[k] ?? "").trim() !== "") ? "true" : "false"
      }
      // Always written, so the saved config says which it is.
      configData[HOME_ASSISTANT_SETTING] = homeAssistantEnabled(dataToSave) ? "true" : "false"

      // Pre-flight: ask the backend whether the proposed drive sizes
      // fit on the backingfiles partition (after a 10% safety reserve
      // capped at 2-10 GB, matching disk_images::available_space_kb).
      // If we're rejected, surface the message inline with a link to
      // the snapshot management UI — never let the apply silently
      // wedge mid-setup. On a fresh install where /backingfiles isn't
      // mounted yet the server returns checked=false and we proceed.
      try {
        const pfRes = await fetch("/api/setup/preflight", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(configData),
        })
        if (pfRes.ok) {
          const pf = await pfRes.json()
          if (pf?.ok === false && pf?.error) {
            setSpaceRejection(pf.error)
            setPhase("wizard")
            setSaving(false)
            return
          }
        }
      } catch { /* network blip — let the real apply path surface any error */ }

      const res = await fetch("/api/setup/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(configData),
      })
      if (!res.ok) throw new Error("Failed to save configuration")

      // Save backup location preference (stored separately from config)
      if (dataToSave._BACKUP_LOCATION) {
        await fetch("/api/config/preference", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: "backup_location", value: dataToSave._BACKUP_LOCATION }),
        }).catch(() => {}) // best-effort
      }

      // Save Community Features prefs (Wraps / Lock Chimes opt-in)
      const communityPrefPuts: Promise<unknown>[] = []
      if (dataToSave._community_wraps_enabled !== undefined) {
        communityPrefPuts.push(fetch("/api/config/preference", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "community_wraps_enabled",
            value: dataToSave._community_wraps_enabled === "true" ? "enabled" : "disabled",
          }),
        }).catch(() => {}))
      }
      if (dataToSave._community_chimes_enabled !== undefined) {
        communityPrefPuts.push(fetch("/api/config/preference", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key: "community_chimes_enabled",
            value: dataToSave._community_chimes_enabled === "true" ? "enabled" : "disabled",
          }),
        }).catch(() => {}))
      }
      if (communityPrefPuts.length > 0) {
        await Promise.all(communityPrefPuts)
        window.dispatchEvent(new CustomEvent("community-prefs-changed"))
      }

      setPhase("applying")
      setSetupMessage("Configuration saved. Starting setup...")

      const runRes = await fetch("/api/setup/run", { method: "POST" })
      if (!runRes.ok) {
        const err = await runRes.json()
        throw new Error(err.error || "Failed to start setup")
      }

      setPhase("running")
      setSetupMessage("Setup is running. The device will reboot several times during this process — this is normal.")
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Unknown error")
      setPhase("wizard")
    } finally {
      setSaving(false)
    }
  }

  // Called when user clicks "Apply & Run Setup" — checks for destructive changes first.
  async function handleApply() {
    // SizeInput commits its value on blur. If the user clicks Apply while
    // still typing in a size field, the typed value (with unit) hasn't
    // flushed yet. Force the active element to blur, then wait one frame
    // for the resulting setState to commit before reading formDataRef.
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur()
    }
    await new Promise<void>((r) => requestAnimationFrame(() => r()))
    const data = formDataRef.current
    if (!setupStatusKnown || (!setupAlreadyFinished && !privacyReviewed)) {
      setCurrentStep(1)
      return
    }

    const firstInvalidIdx = steps.findIndex((_, i) => getStepError(i, data, setupAlreadyFinished, setupStatusKnown) !== null)
    if (firstInvalidIdx !== -1) {
      setCurrentStep(firstInvalidIdx)
      setSaveError(getStepError(firstInvalidIdx, data, setupAlreadyFinished, setupStatusKnown))
      return
    }

    const changes = detectDestructiveChanges(data, originalDataRef.current)
    if (changes.length > 0) {
      setDestructiveWarning(changes)
      return
    }

    doApply(data)
  }

  // User confirmed: apply everything including destructive changes.
  function handleApplyAll() {
    setDestructiveWarning(null)
    doApply(formData)
  }

  // User chose to skip destructive changes: revert those fields to original values.
  function handleSkipDestructive() {
    if (!destructiveWarning || !originalDataRef.current) return
    const safeData = { ...formData }
    for (const change of destructiveWarning) {
      if (change.key === "USE_EXFAT") {
        // Revert filesystem type AND all size fields (since exFAT change affects all)
        safeData.USE_EXFAT = originalDataRef.current.USE_EXFAT ?? "true"
      } else {
        safeData[change.key] = originalDataRef.current[change.key] ?? ""
      }
    }
    setDestructiveWarning(null)
    doApply(safeData)
  }

  const isLast = currentStep === steps.length - 1
  const isFirst = currentStep === 0
  async function selectStep(index: number) {
    if (navigationPending.current) return
    if (index <= currentStep) { setCurrentStep(index); return }
    if (index > 1 && (!setupStatusKnown || (!setupAlreadyFinished && !privacyReviewed)) && currentStep !== 1) {
      setCurrentStep(1)
      return
    }
    navigationPending.current = true
    setNavigating(true)
    try {
      if (beforeContinue.current && !await beforeContinue.current()) return
      if (currentStep === 1) {
        if (!setupStatusKnown || !beforeContinue.current) return
        setPrivacyReviewed(true)
      }
      for (let step = 0; step < index; step++) {
        if (step === 1 && currentStep === 1) continue
        if (getStepError(step, formDataRef.current, setupAlreadyFinished, setupStatusKnown) !== null) { setCurrentStep(step); return }
      }
      setSaveError(null)
      setCurrentStep(index)
    } finally {
      navigationPending.current = false
      setNavigating(false)
    }
  }

  // ── Destructive change warning dialog ──
  if (destructiveWarning) {
    return (
      <DialogLayer label="Confirm drive changes" onClose={() => setDestructiveWarning(null)}>
        <div className="glass-card setup-wizard-glass flex w-full max-w-lg flex-col gap-5 p-8">
          <div className="flex items-start gap-4">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-amber-500/20">
              <WarningIcon className="h-6 w-6 text-amber-400" />
            </div>
            <div>
              <h2 className="text-lg font-semibold text-slate-100">
                {isRestoreFlow ? "Drive Sizes Changed From Backup" : "Data Will Be Deleted"}
              </h2>
              <p className="mt-1 text-sm text-slate-400">
                {isRestoreFlow
                  ? "You changed drive sizes from what was in your backup. This will cause the SSD to be reformatted, which will erase all existing footage and data on the affected drives."
                  : "The following changes require drive images to be recreated. All data on the affected drives will be permanently lost."}
              </p>
            </div>
          </div>

          <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 p-4">
            <ul className="space-y-3">
              {destructiveWarning.map((change) => (
                <li key={change.key} className="flex flex-col gap-0.5">
                  <span className="text-sm font-medium text-slate-200">{change.label}</span>
                  <span className="text-xs text-slate-400">{change.reason}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
            <button
              onClick={() => setDestructiveWarning(null)}
              className="rounded-lg border border-white/10 bg-white/5 px-4 py-2 text-sm font-medium text-slate-300 transition-colors hover:bg-white/10"
            >
              Cancel
            </button>
            <button
              onClick={handleSkipDestructive}
              className="rounded-lg border border-blue-500/30 bg-blue-500/10 px-4 py-2 text-sm font-medium text-blue-400 transition-colors hover:bg-blue-500/20"
            >
              {isRestoreFlow ? "Restore Backup Sizes" : "Skip Data-Affecting Changes"}
            </button>
            <button
              onClick={handleApplyAll}
              className="rounded-lg bg-red-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-red-600"
            >
              {isRestoreFlow ? "Continue & Reformat" : "Delete Data & Apply All"}
            </button>
          </div>
        </div>
      </DialogLayer>
    )
  }

  // ── Progress screen (shown after Apply) ──
  if (phase !== "wizard") {
    const isInProgress = phase === "applying" || phase === "running" || phase === "rebooting" || phase === "finalizing"
    return (
      <DialogLayer label="Setup progress" onClose={onClose} dismissable={!isInProgress}>
        <div className="glass-card setup-wizard-glass flex w-full max-w-2xl flex-col gap-6 p-8 lg:max-w-5xl">
          {isInProgress ? (
            <>
              <div className="text-center">
                <h2 className="text-xl font-semibold text-slate-100">
                  {phase === "finalizing" ? "Almost Done!" : "Setting Up Sentry USB"}
                </h2>
                <p className="mt-2 text-sm text-slate-400">{setupMessage}</p>
                {phase !== "finalizing" && (
                  <p className="mt-2 text-xs text-slate-600">
                    The device will reboot multiple times — this is normal. Do not power off.
                  </p>
                )}
                {phase === "finalizing" && (
                  <p className="mt-2 text-xs text-slate-600">
                    Performing final reboot. This page will redirect automatically.
                  </p>
                )}
                {(phase === "rebooting" || phase === "finalizing") &&
                  deviceIp && window.location.hostname !== deviceIp && (
                  <p className="mt-2 text-xs text-slate-500">
                    If this page doesn't reconnect, open{" "}
                    <a href={`http://${deviceIp}`} className="text-blue-400 hover:underline">
                      http://{deviceIp}
                    </a>{" "}
                    in a new tab — sentryusb.local can stop resolving between reboots.
                  </p>
                )}
              </div>
              <SetupProgress phase={phase} deviceIp={deviceIp ?? undefined} />
            </>
          ) : phase === "complete" ? (
            <>
              <div className="text-center">
                <h2 className="text-xl font-semibold text-slate-100">
                  Setup Complete!
                </h2>
                <p className="mt-2 text-sm text-slate-400">{setupMessage}</p>
              </div>
              <SetupProgress complete phase="complete" />
              <div className="flex justify-center">
                <button
                  onClick={onClose}
                  className="rounded-xl bg-blue-500 px-6 py-2.5 text-sm font-medium text-white transition-colors hover:bg-blue-600"
                >
                  Go to Dashboard
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="text-center">
                <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-full bg-red-500/20">
                  <ErrorIcon className="h-7 w-7 text-red-400" />
                </div>
                <h2 className="text-xl font-semibold text-slate-100">Setup Error</h2>
                <p className="mt-2 text-sm text-red-400">{setupMessage}</p>
              </div>
              <SetupProgress phase="error" />
              <div className="flex justify-center gap-3">
                <button
                  onClick={() => { setPhase("wizard"); setCurrentStep(steps.length - 1) }}
                  className="rounded-xl border border-white/10 bg-white/5 px-4 py-2.5 text-sm font-medium text-slate-300 transition-colors hover:bg-white/10"
                >
                  Back to Wizard
                </button>
                <button
                  onClick={handleApply}
                  className="rounded-xl bg-blue-500 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-blue-600"
                >
                  Retry
                </button>
              </div>
            </>
          )}
        </div>
      </DialogLayer>
    )
  }

  // ── Wizard steps ──
  return (
    <DialogLayer label="Setup Wizard" onClose={onClose} dismissable={!navigating}>
      <div className="glass-card setup-wizard-glass relative flex h-[min(90vh,900px)] w-full max-w-5xl flex-col overflow-hidden">
        {/* Header with step indicator */}
        <div className="shrink-0 border-b border-white/5 px-6 py-4">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-lg font-semibold text-slate-100">
              Setup Wizard
            </h2>
            <button
              onClick={onClose}
              disabled={navigating}
              className="rounded-lg px-3 py-1 text-sm text-slate-500 hover:bg-white/5 hover:text-slate-300"
            >
              Cancel
            </button>
          </div>

          {/* Step progress bar */}
          <p className="mb-2 text-sm text-slate-300" aria-live="polite">Step {currentStep + 1} of {steps.length} · {steps[currentStep].title}</p>
          <div className="mb-2 sm:hidden"><SelectMenu label="Go to setup step" fullWidth disabled={navigating} value={String(currentStep)}
            onChange={value => selectStep(Number(value))}
            options={steps.map((step, index) => ({ value: String(index), label: `${index + 1}. ${step.title}` }))} /></div>
          <div className="setup-stepper hidden sm:flex" aria-label="Setup steps">
            {steps.map((step, i) => (
              <button
                key={step.id}
                onClick={() => selectStep(i)}
                disabled={navigating}
                className="setup-step group"
                aria-current={i === currentStep ? "step" : undefined}
                aria-label={`Step ${i + 1}: ${step.title}`}
                title={step.title}
              >
                <div
                  className={cn(
                    "h-1 w-full rounded-full transition-all",
                    i === currentStep
                      ? "bg-blue-400"
                      : i < currentStep && getStepError(i, formData, setupAlreadyFinished, setupStatusKnown) !== null
                        ? "bg-red-500/70"
                        : i < currentStep
                          ? "bg-blue-500"
                          : "bg-slate-800"
                  )}
                />
                <span
                  className={cn(
                    "font-medium",
                    i === currentStep ? "text-slate-200" : i < currentStep ? "text-slate-400" : "text-slate-500"
                  )}
                >
                  {step.title}
                </span>
              </button>
            ))}
          </div>
        </div>

        {/* Step content */}
        <div key={currentStep} className="flex-1 overflow-y-auto px-6 py-5">
          <StepComponent
            data={formData}
            onChange={handleChange}
            onBatchChange={handleBatchChange}
            setupAlreadyFinished={setupAlreadyFinished}
            setupStatusKnown={setupStatusKnown}
            registerBeforeContinue={registerBeforeContinue}
          />
        </div>

        {/* Footer navigation */}
        <div className="shrink-0 border-t border-white/5 px-6 py-4">
          {/*
            Re-run-aware "data preserved" banner. Only shown on the
            final step of an already-completed setup, when no
            destructive change is staged. Communicates clearly that
            hitting Apply will not touch the partition or drive
            images — the user is just updating a config value. This
            removes the surprise factor that drove the original
            "I changed my archive server and lost everything"
            complaint.
          */}
          {isLast
            && setupAlreadyFinished
            // originalDataRef must stay a ref (apply handlers read it at event
            // time); every write is paired with a setFormData, so this render
            // read is never stale.
            // eslint-disable-next-line react-hooks/refs
            && detectDestructiveChanges(formData, originalDataRef.current).length === 0
            && !saveError
            && !currentStepError
            && !spaceRejection && (
              <div className="mb-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
                <span className="font-medium">Your data is safe.</span>{" "}
                Setup will only update settings — the dashcam drive,
                snapshots, and other drives will be preserved.
              </div>
            )}
          {spaceRejection && (
            <div className="mb-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs">
              <p className="font-medium text-amber-300">Not enough free space</p>
              <p className="mt-1 text-slate-300">{spaceRejection}</p>
              <a
                href="/snapshots"
                className="mt-2 inline-block text-amber-300 underline hover:text-amber-200"
              >
                Open snapshot management →
              </a>
            </div>
          )}
          {setupStatusError && (
            <div className="mb-2 flex items-center gap-2 text-sm text-red-400" role="alert">
              <span>{setupStatusError}</span>
              <button type="button" className="underline" onClick={() => {
                setSetupStatusError(null)
                setSetupStatusKnown(false)
                setSetupStatusReload(value => value + 1)
              }}>Retry setup status</button>
            </div>
          )}
          {saveError && (
            <p className="mb-2 text-sm text-red-400">{saveError}</p>
          )}
          {currentStepError && (
            <p className="mb-2 text-sm text-red-400">{currentStepError}</p>
          )}
          <div className="flex items-center justify-between">
            <button
              onClick={() => selectStep(currentStep - 1)}
              disabled={isFirst || navigating}
              className={cn(
                "flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium transition-colors",
                isFirst
                  ? "text-slate-600"
                  : "text-slate-400 hover:bg-white/5 hover:text-slate-200"
              )}
            >
              <ChevronLeftIcon className="h-4 w-4" />
              Back
            </button>

            <span className="text-xs text-slate-600">
              {currentStep + 1} / {steps.length}
            </span>

            {isLast ? (
              <button
                onClick={handleApply}
                disabled={saving}
                className="flex items-center gap-1.5 rounded-lg bg-blue-500 px-5 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-600 disabled:opacity-50"
              >
                {saving ? (
                  <ProgressActivityIcon className="h-4 w-4 animate-spin" />
                ) : (
                  <CheckIcon className="h-4 w-4" />
                )}
                Apply & Run Setup
              </button>
            ) : (
              <button
                onClick={() => selectStep(currentStep + 1)}
                disabled={!!currentStepError || navigating}
                className="flex items-center gap-1.5 rounded-lg bg-blue-500/20 px-4 py-2 text-sm font-medium text-blue-400 transition-colors hover:bg-blue-500/30 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Next
                <ChevronRightIcon className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    </DialogLayer>
  )
}
