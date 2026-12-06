import { useCallback, useEffect, useRef, useState } from "react"
import { createFinalRebootWatch } from "@/lib/finalReboot"

/** Where a setup run is. "idle" is before one starts (or after it was sent back). */
export type SetupPhase = "idle" | "applying" | "running" | "rebooting" | "finalizing" | "complete" | "error"

export const RUNNING_MESSAGE =
  "Setup is running. The device will reboot several times during this process — this is normal."

/**
 * Follows a setup run from the moment the config is saved to the final
 * reboot: status polling, the live WebSocket updates, and the device IP to
 * offer when sentryusb.local stops resolving between reboots.
 */
export function useSetupMonitor() {
  const [phase, setPhase] = useState<SetupPhase>("idle")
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

  // Capture the device IP whenever the server is reachable so the reboot
  // waits can suggest it as a fallback URL. Refresh on entering "running"
  // in case the address changed since mount.
  useEffect(() => {
    if (phase !== "idle" && phase !== "running") return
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
          setSetupMessage(RUNNING_MESSAGE)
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
            // The Pi reports "running" as setup_status and the outcome as setup.
            if (msg.type === "setup_status" || msg.type === "setup") {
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

  /** The config is saved; the run is being started. */
  const markApplying = useCallback(() => {
    setPhase("applying")
    setSetupMessage("Configuration saved. Starting setup...")
  }, [])
  /** The run has started. */
  const markRunning = useCallback(() => {
    setPhase("running")
    setSetupMessage(RUNNING_MESSAGE)
  }, [])
  /** Back to before the run, to edit and try again. */
  const reset = useCallback(() => setPhase("idle"), [])

  return { phase, setupMessage, deviceIp, markApplying, markRunning, reset }
}
