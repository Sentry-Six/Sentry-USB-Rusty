import { useEffect, useRef, useState } from "react"
import type { PiStatus } from "@/lib/api"

/**
 * The Pi's tools, as the old device strip had them: health check, speed
 * test, connecting the USB drives to the car, and restarting (pressed
 * twice: the first press asks, the second restarts).
 */
export function useDeviceTools(status: PiStatus | null, refreshStatus: () => Promise<void>) {
  const [healthOpen, setHealthOpen] = useState(false)
  const [speedOpen, setSpeedOpen] = useState(false)
  const [confirmRestart, setConfirmRestart] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [toggling, setToggling] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (confirmTimer.current) clearTimeout(confirmTimer.current) }, [])

  async function restart() {
    setError(null)
    if (!confirmRestart) {
      setConfirmRestart(true)
      confirmTimer.current = setTimeout(() => setConfirmRestart(false), 10000)
      return
    }
    if (confirmTimer.current) clearTimeout(confirmTimer.current)
    setConfirmRestart(false)
    try {
      const response = await fetch("/api/system/reboot", { method: "POST" })
      if (!response.ok) throw new Error()
      setRestarting(true)
    } catch {
      setError("Reboot failed")
    }
  }

  async function toggleUsb() {
    setError(null)
    setToggling(true)
    try {
      const response = await fetch("/api/system/toggle-drives", { method: "POST" })
      if (!response.ok) throw new Error()
      await refreshStatus()
    } catch {
      setError("Toggle failed")
    } finally {
      setToggling(false)
    }
  }

  const usbConnected = status ? status.drives_active === "yes" : null
  return {
    error,
    restartLabel: restarting ? "Rebooting…" : confirmRestart ? "Confirm Restart" : "Restart Pi",
    restarting,
    restart,
    usbLabel: usbConnected === null ? "Toggle USB" : usbConnected ? "Disconnect USB" : "Connect USB",
    toggling,
    toggleUsb,
    openHealth: () => setHealthOpen(true),
    openSpeed: () => setSpeedOpen(true),
    healthOpen,
    speedOpen,
    closeHealth: () => setHealthOpen(false),
    closeSpeed: () => setSpeedOpen(false),
  }
}

export type DeviceTools = ReturnType<typeof useDeviceTools>
