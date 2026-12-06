import { useState } from "react"
import { Link } from "react-router-dom"
import { LocationOnIcon, ProgressActivityIcon, ScheduleIcon } from "@/components/icons"
import { Callout, RowButton, SettingRow } from "@/components/settings/rows/SettingsRows"
import { LiveDot, Pill } from "@/components/ui/Pill"
import { RowSegmented } from "@/components/settings/rows/RowControls"
import { useAwayMode, type AwayModeKind } from "@/hooks/useAwayMode"
import { cn } from "@/lib/utils"
import { fieldClass } from "./fieldStyles"

const AWAY_PRESETS = [
  { value: 60, label: "1 h" },
  { value: 120, label: "2 h" },
  { value: 240, label: "4 h" },
  { value: 480, label: "8 h" },
]

const MODE_OPTIONS: { value: AwayModeKind; label: string }[] = [
  { value: "manual", label: "Manual" },
  { value: "auto", label: "Automatic" },
]

/** Where Automatic mode's home area is edited: the Car area's home location row. */
export const HOME_LOCATION_LINK = "/settings?area=car&row=car-home-location"

function choiceClass(active: boolean) {
  return cn(
    "rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors",
    active
      ? "border-blue-500/40 bg-blue-500/10 text-blue-400"
      : "border-white/5 bg-white/[0.02] text-slate-400 hover:bg-white/[0.05]",
  )
}

function formatRemaining(sec: number) {
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  if (h > 0) return `${h}h ${m}m remaining`
  return `${m}m remaining`
}

/**
 * Away Mode's rows: Manual (a timer) or Automatic (on while the car is away
 * from home), with everything the old Away Mode card showed. While the
 * access point is not set up, a single row says so.
 */
export function AwayModeRows() {
  const { status, statusError, actionError, refresh, enable, disable, setMode } = useAwayMode()
  // Avoid a disabled-state flash before the first compatible response.
  const apConfigured = status.ap_configured !== false
  const apError = statusError || status.ap_error
  const operationError = actionError || status.ap_start_error
  const mode: AwayModeKind = status.mode ?? "manual"
  const [selectedDuration, setSelectedDuration] = useState(240)
  const [customHours, setCustomHours] = useState("")
  const [customMinutes, setCustomMinutes] = useState("")
  const [useCustom, setUseCustom] = useState(false)
  const [enabling, setEnabling] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [enablingBle, setEnablingBle] = useState(false)

  const isActive = status.state === "active"
  // The AP is up during a manual timer or an automatic away decision.
  const apUp = mode === "auto" ? status.ap_on === true : isActive

  if (apError) {
    return (
      <SettingRow id="away-mode">
        <div className="flex items-center justify-between gap-3">
          <p role="alert" className="text-xs text-amber-300">{apError}</p>
          <RowButton onClick={() => void refresh()}>Retry</RowButton>
        </div>
      </SettingRow>
    )
  }
  if (!apConfigured) {
    return (
      <SettingRow id="away-mode">
        <p className="t-xs">Turn on the WiFi access point first</p>
      </SettingRow>
    )
  }

  function customTotal() {
    return (parseInt(customHours) || 0) * 60 + (parseInt(customMinutes) || 0)
  }

  function durationMin() {
    return useCustom ? Math.min(Math.max(customTotal(), 1), 1440) : selectedDuration
  }

  async function confirmEnable() {
    const minutes = durationMin()
    setConfirmOpen(false)
    setEnabling(true)
    await enable(minutes)
    setEnabling(false)
  }

  function progress() {
    // Zero remaining is a real timer value, not missing data.
    if (!status.enabled_at || !status.expires_at || status.remaining_sec == null) return 0
    const total = (new Date(status.expires_at).getTime() - new Date(status.enabled_at).getTime()) / 1000
    if (total <= 0) return 0
    return Math.max(0, Math.min(100, ((total - status.remaining_sec) / total) * 100))
  }

  async function enableBle() {
    setEnablingBle(true)
    try {
      await fetch("/api/system/ble-enabled", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      })
    } catch {
      /* leave the warning up; user can retry */
    } finally {
      setEnablingBle(false)
    }
  }

  const modeNotes = (operationError || status.ap_starting) && (
    <div className="space-y-1">
      {operationError && <p role="alert" className="text-xs text-amber-300">{operationError}</p>}
      {status.ap_start_error && mode === "auto" && <p className="text-xs text-slate-400">Automatic mode will retry while the car remains away.</p>}
      {status.ap_starting && <p role="status" className="text-xs text-blue-400">Starting the hotspot…</p>}
    </div>
  )

  return (
    <>
      <SettingRow id="away-mode" label="Mode" below={modeNotes}
        tags={apUp && <Pill kind="sky" className="ml-2 align-middle"><LiveDot /> Active</Pill>}>
        <RowSegmented<AwayModeKind> label="Away Mode" options={MODE_OPTIONS} value={mode} onChange={(next) => void setMode(next)} />
      </SettingRow>

      {mode === "auto" ? (
        <SettingRow id="away-mode-home" label="Home area"
          below={<>
            {status.ble_ready === false && (
              <Callout tone="amber" title="Automatic needs BLE telemetry.">
                <p>The car’s location comes over BLE, which needs the Pi paired as a key to your car. Turn it on, then pair from the Bluetooth card.</p>
                <RowButton className="mt-2" onClick={() => void enableBle()} disabled={enablingBle}>
                  {enablingBle && <ProgressActivityIcon className="h-3 w-3 animate-spin" />}
                  Turn on BLE telemetry
                </RowButton>
              </Callout>
            )}
            {status.geofence_configured !== false && <AutoStatus />}
          </>}>
          {status.geofence_configured === false
            ? <span className="text-xs text-amber-400/80">Not set</span>
            : <span className="t-xs">Set</span>}
          <Link to={HOME_LOCATION_LINK}
            className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:bg-white/10">
            Edit on map
          </Link>
        </SettingRow>
      ) : isActive ? (
        <SettingRow id="away-mode-timer" label="Turned on"
          below={
            <div className="h-1 overflow-hidden rounded-full bg-white/5">
              <div className="h-full rounded-full bg-blue-500/60 transition-all duration-1000" style={{ width: `${progress()}%` }} />
            </div>
          }>
          <span className="flex items-center gap-1.5 text-xs font-medium text-blue-400">
            <ScheduleIcon className="h-3 w-3" />
            {formatRemaining(status.remaining_sec ?? 0)}
          </span>
          <RowButton kind="danger" onClick={() => void disable()}>Disable</RowButton>
        </SettingRow>
      ) : (
        <SettingRow id="away-mode-timer" label="Turn on for"
          below={(status.has_rtc === false || useCustom || confirmOpen || status.ap_starting) && (
            <div className="space-y-2">
              {useCustom && (
                <div className="flex items-center justify-end gap-1.5">
                  <input type="number" min="0" max="24" step="1" placeholder="0" aria-label="Hours" value={customHours}
                    onChange={(event) => setCustomHours(event.target.value)} className={fieldClass(false, "w-16")} />
                  <span className="t-xs">hrs</span>
                  <input type="number" min="0" max="59" step="1" placeholder="0" aria-label="Minutes" value={customMinutes}
                    onChange={(event) => setCustomMinutes(event.target.value)} className={fieldClass(false, "w-16")} />
                  <span className="t-xs">min</span>
                </div>
              )}
              {status.ap_starting && (
                <div className="flex justify-end">
                  <RowButton kind="danger" onClick={() => void disable()}>Cancel startup</RowButton>
                </div>
              )}
              {status.has_rtc === false && (
                <Callout tone="amber">No RTC detected — timer saved every 30s, may lose accuracy on reboot.</Callout>
              )}
              {confirmOpen && (
                <Callout tone="amber" title="You may lose connection to this page">
                  <p>
                    Enabling Away Mode will start the WiFi hotspot and disconnect from your home network.
                    {status.ap_ssid && <> To continue using the web UI, connect your device to <b className="font-medium">"{status.ap_ssid}"</b></>}
                    {status.ap_ip && <> and navigate to <b className="font-medium">http://{status.ap_ip}</b></>}
                    .
                  </p>
                  <div className="mt-2 flex gap-2">
                    <RowButton onClick={() => void confirmEnable()}>Enable Away Mode</RowButton>
                    <RowButton onClick={() => setConfirmOpen(false)}>Cancel</RowButton>
                  </div>
                </Callout>
              )}
            </div>
          )}>
          {AWAY_PRESETS.map((preset) => (
            <button key={preset.value} type="button" aria-pressed={!useCustom && selectedDuration === preset.value}
              className={choiceClass(!useCustom && selectedDuration === preset.value)}
              onClick={() => { setSelectedDuration(preset.value); setUseCustom(false) }}>
              {preset.label}
            </button>
          ))}
          <button type="button" aria-pressed={useCustom} className={choiceClass(useCustom)} onClick={() => setUseCustom(true)}>Custom</button>
          <RowButton kind="primary" onClick={() => setConfirmOpen(true)}
            disabled={enabling || status.ap_starting || (useCustom && customTotal() <= 0)}>
            {enabling || status.ap_starting ? "Starting..." : "Enable"}
          </RowButton>
        </SettingRow>
      )}

      <SettingRow id="away-mode-access-point" label="Access point"
        hint={apUp
          ? status.ap_ssid || status.ap_ip
            ? "Connect to this network to reach the UI from inside the car."
            : "Bringing up the access point…"
          : mode === "auto"
            ? "While you’re away, the Pi broadcasts its own WiFi network. The SSID and IP to join will appear here."
            : "Once Away Mode is on, the Pi broadcasts its own WiFi network. The SSID and IP to join will appear here."}>
        {apUp && (status.ap_ssid || status.ap_ip) && (
          <span className="flex flex-col items-end text-xs">
            {status.ap_ssid && <span className="font-medium text-slate-200">{status.ap_ssid}</span>}
            {status.ap_ip && <span className="t-mono text-slate-400">{status.ap_ip}</span>}
          </span>
        )}
      </SettingRow>
    </>
  )
}

/** Where Automatic mode stands: waiting for a location, or home or away. */
function AutoStatus() {
  const { status } = useAwayMode()
  if (status.gps_stale) return <p className="text-xs text-slate-500">Waiting for a fresh location (the car may be asleep)…</p>
  if (status.is_home == null) return <p className="text-xs text-slate-500">Waiting for the car’s location…</p>
  return (
    <p className="flex items-center gap-2 text-xs">
      <LocationOnIcon className="h-3 w-3 text-blue-400" />
      <span className="text-slate-300">
        Currently <span className="font-medium">{status.is_home ? "home" : "away"}</span> — access point{" "}
        <span className={status.ap_on ? "font-medium text-blue-400" : "text-slate-400"}>{status.ap_on ? "on" : "off"}</span>
      </span>
    </p>
  )
}
