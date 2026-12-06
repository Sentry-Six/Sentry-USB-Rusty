import { useCallback, useEffect, useRef, useState } from "react"
import { RowButton, RowError } from "@/components/settings/rows/SettingsRows"

// The paired-phone list from MobileNotificationsSection, as a row's content.

type PairedDevice = { id: string; device_name: string; platform: string; paired_at: string }

const DEVICE_LOAD_TIMEOUT_MS = 12_000

function pairedDeviceList(value: unknown): PairedDevice[] {
  if (!value || typeof value !== "object" || !("devices" in value) || !Array.isArray(value.devices)) {
    throw new Error("The device returned an invalid paired-device list.")
  }
  if (("error" in value && value.error) || ("success" in value && value.success === false)) {
    throw new Error("Could not load paired devices. Please retry.")
  }
  const ids = new Set<string>()
  return (value.devices as unknown[]).map((item) => {
    if (!item || typeof item !== "object") throw new Error("The device returned an invalid paired-device list.")
    const device = item as Record<string, unknown>
    const id = typeof device.id === "string" && device.id ? device.id : device.pairing_id
    if (typeof id !== "string" || !id || ids.has(id) || typeof device.device_name !== "string" || typeof device.platform !== "string") {
      throw new Error("The device returned an invalid paired-device list.")
    }
    ids.add(id)
    return { id, device_name: device.device_name, platform: device.platform, paired_at: typeof device.paired_at === "string" ? device.paired_at : "" }
  })
}

export function PairedPhones() {
  const [devices, setDevices] = useState<PairedDevice[]>([])
  const [loading, setLoading] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const request = useRef<{ controller: AbortController; deadline: ReturnType<typeof setTimeout> | null } | null>(null)
  const mounted = useRef(false)

  const load = useCallback(async () => {
    const previous = request.current
    previous?.controller.abort()
    if (previous?.deadline) clearTimeout(previous.deadline)
    const mine = { controller: new AbortController(), deadline: null as ReturnType<typeof setTimeout> | null }
    request.current = mine
    const current = () => mounted.current && request.current === mine && !mine.controller.signal.aborted
    mine.deadline = setTimeout(() => {
      if (!current()) return
      mine.controller.abort()
      request.current = null
      setLoading(false)
      setLoadError("Loading paired devices timed out. Check the Pi’s internet connection and retry.")
    }, DEVICE_LOAD_TIMEOUT_MS)
    try {
      const response = await fetch("/api/notifications/paired-devices", { signal: mine.controller.signal })
      if (!response.ok) throw new Error("Could not load paired devices. Check the Pi’s internet connection and retry.")
      if (!/application\/json|\+json/i.test(response.headers.get("content-type") ?? "")) {
        throw new Error("The device returned a web page instead of paired-device data.")
      }
      const list = pairedDeviceList(await response.json())
      if (!current()) return
      setDevices(list)
      setLoaded(true)
    } catch (reason) {
      if (current()) setLoadError(reason instanceof Error ? reason.message : "Could not load paired devices.")
    } finally {
      if (mine.deadline) clearTimeout(mine.deadline)
      if (current()) {
        request.current = null
        setLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    void load()
    return () => {
      mounted.current = false
      const pending = request.current
      request.current = null
      pending?.controller.abort()
      if (pending?.deadline) clearTimeout(pending.deadline)
    }
  }, [load])

  function reload() {
    setLoading(true)
    setLoadError(null)
    void load()
  }

  async function remove(id: string) {
    if (removing) return
    setRemoving(id)
    setError(null)
    try {
      const response = await fetch(`/api/notifications/paired-devices/${encodeURIComponent(id)}`, { method: "DELETE" })
      if (!response.ok) throw new Error("Could not remove this device. Please retry.")
      setDevices((list) => list.filter((device) => device.id !== id))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not remove this device.")
    } finally {
      setRemoving(null)
    }
  }

  return (
    <div className="flex flex-col gap-2">
      {devices.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {devices.map((device) => (
            <li key={device.id} className="flex items-center gap-3 rounded-[10px] border border-white/[0.06] bg-white/[0.02] px-3 py-2">
              <span className="text-sm text-slate-300">{device.device_name}</span>
              <span className="rounded-md bg-white/5 px-1.5 py-0.5 text-[10px] font-medium text-slate-500">{device.platform.toUpperCase()}</span>
              <span className="flex-1" />
              <RowButton kind="danger" aria-label={`Remove ${device.device_name}`} disabled={removing !== null || loading}
                onClick={() => void remove(device.id)}>
                Remove
              </RowButton>
            </li>
          ))}
        </ul>
      )}
      {loading && <p role="status" className="text-xs text-slate-400">{loaded ? "Refreshing paired devices..." : "Loading paired devices..."}</p>}
      {!loading && loaded && !loadError && devices.length === 0 && <p className="text-xs text-slate-500">No mobile devices paired yet.</p>}
      {loadError && (
        <RowError>
          {loadError} <button type="button" className="text-blue-400" disabled={loading} onClick={reload}>Retry</button>
        </RowError>
      )}
      {error && <RowError>{error}</RowError>}
      {loaded && !loadError && (
        <div>
          <RowButton aria-label="Refresh paired devices" disabled={loading || removing !== null} onClick={reload}>Refresh</RowButton>
        </div>
      )}
    </div>
  )
}
