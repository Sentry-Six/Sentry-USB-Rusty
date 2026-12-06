import { useEffect, useState } from "react"
import { Link } from "react-router-dom"
import { CloseIcon, ProgressActivityIcon, WifiIcon, WifiOffIcon } from "@/components/icons"
import { cn } from "@/lib/utils"
import { useConnectionStatus, type ConnectionState } from "@/hooks/useConnectionStatus"
import { getStoredAwayMode } from "@/hooks/useAwayMode"

export function ConnectionBanner() {
  const { state, degraded, retry } = useConnectionStatus()
  const [hasDisconnected, setHasDisconnected] = useState(state !== "connected")
  if (state !== "connected" && !hasDisconnected) setHasDisconnected(true)

  // Degradation outranks connectivity and cannot be dismissed.
  if (degraded === "footage_unavailable") {
    return (
      <div className="mb-4 flex items-start gap-3 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300">
        <WifiOffIcon className="h-4 w-4 shrink-0 mt-0.5" />
        <div className="flex-1 space-y-1">
          <p className="font-medium">Footage drive not found</p>
          <p className="text-xs text-red-400/70">
            Sentry USB can&apos;t find or mount the drive that holds your
            footage, so the car has no USB drive to record to. Your drive
            history is stored on that drive and comes back with it. Check
            the drive&apos;s cable and power, or run Repair Storage in
            Settings.
          </p>
          <div className="flex gap-3">
            <Link to="/settings?area=footage" className="inline-block text-xs underline">
              Open Repair Storage
            </Link>
            <Link to="/logs?tab=diagnostics" className="inline-block text-xs underline">
              Open Diagnostics
            </Link>
          </div>
        </div>
      </div>
    )
  }
  if (degraded) {
    return (
      <div className="mb-4 flex items-start gap-3 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300">
        <WifiOffIcon className="h-4 w-4 shrink-0 mt-0.5" />
        <div className="flex-1 space-y-1">
          <p className="font-medium">Database unavailable</p>
          <p className="text-xs text-red-400/70">
            Sentry USB cannot open its drive history database. Recording
            status must be checked separately. Capture diagnostics before
            rebooting, or check Settings &gt; Storage for repair options.
          </p>
          <Link to="/logs?tab=diagnostics" className="inline-block text-xs underline">
            Open Diagnostics
          </Link>
        </div>
      </div>
    )
  }

  if (state === "connected" && !hasDisconnected) return null
  return <ConnectionNotice key={state} displayState={state === "connected" ? "connected-flash" : state} retry={retry} />
}

function ConnectionNotice({ displayState, retry }: {
  displayState: Exclude<ConnectionState, "connected"> | "connected-flash"
  retry: () => void
}) {
  const [dismissed, setDismissed] = useState(false)
  const [expired, setExpired] = useState(false)
  useEffect(() => {
    if (displayState !== "connected-flash") return
    const timer = setTimeout(() => setExpired(true), 3000)
    return () => clearTimeout(timer)
  }, [displayState])
  if (dismissed || expired) return null

  // Away Mode persists its deadline before the connection drops.
  const awayInfo = (displayState === "disconnected" || displayState === "reconnecting")
    ? getStoredAwayMode()
    : null

  if (awayInfo) {
    const enabledDate = new Date(awayInfo.enabled_at)
    const timeStr = enabledDate.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })

    return (
      <div className="mb-4 flex items-start gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-300">
        <WifiIcon className="h-4 w-4 shrink-0 mt-0.5" />
        <div className="flex-1 space-y-1">
          <p className="font-medium">Away Mode is active</p>
          <p className="text-xs text-amber-400/70">
            Away Mode was enabled at {timeStr}. The Pi has disconnected from your home WiFi and will not reconnect until the timer expires.
            {awayInfo.ap_ssid && (
              <> Connect to <span className="font-medium text-amber-300">"{awayInfo.ap_ssid}"</span></>
            )}
            {awayInfo.ap_ip && (
              <> and open <span className="font-medium text-amber-300">http://{awayInfo.ap_ip}</span></>
            )}
            {(awayInfo.ap_ssid || awayInfo.ap_ip) && <> to access the web UI.</>}
          </p>
        </div>

        <button
          onClick={() => setDismissed(true)}
          className="shrink-0 rounded p-0.5 opacity-50 transition-opacity hover:opacity-100"
        >
          <CloseIcon className="h-3.5 w-3.5" />
        </button>
      </div>
    )
  }

  return (
    <div
      className={cn(
        "mb-4 flex items-center gap-3 rounded-lg border px-4 py-2.5 text-sm transition-all",
        displayState === "disconnected" && "border-red-500/30 bg-red-500/10 text-red-300",
        displayState === "reconnecting" && "border-amber-500/30 bg-amber-500/10 text-amber-300",
        displayState === "connected-flash" && "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
      )}
    >
      {displayState === "reconnecting" && (
        <ProgressActivityIcon className="h-4 w-4 shrink-0 animate-spin" />
      )}
      {displayState === "disconnected" && (
        <WifiOffIcon className="h-4 w-4 shrink-0" />
      )}
      {displayState === "connected-flash" && (
        <WifiIcon className="h-4 w-4 shrink-0" />
      )}

      <span className="flex-1">
        {displayState === "reconnecting" && "Reconnecting to Sentry USB..."}
        {displayState === "disconnected" &&
          "Connection lost — check that Sentry USB is powered on and connected to the same network."}
        {displayState === "connected-flash" && "Connected"}
      </span>

      {displayState === "disconnected" && (
        <button
          onClick={retry}
          className="shrink-0 rounded-md border border-red-500/30 px-3 py-1 text-xs font-medium text-red-300 transition-colors hover:bg-red-500/20"
        >
          Retry
        </button>
      )}

      <button
        onClick={() => setDismissed(true)}
        className="shrink-0 rounded p-0.5 opacity-50 transition-opacity hover:opacity-100"
      >
        <CloseIcon className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}
