import { useEffect, useState } from "react"

// The home location is kept twice: Keep Accessory's geofence
// (`/api/system/keep-accessory-config`, which Charging also reads) and Away
// Mode's (`/api/away-mode/config`). Both share the center keys; each has its
// own radius. Settings edits them as one: it shows Keep Accessory's copy and
// saves to both.

export interface HomeLocation {
  lat: number | null
  lon: number | null
  radiusM: number
}

export interface KeepAccessoryState {
  enabled: boolean
  home: HomeLocation
  /** Away Mode's copy differs from Keep Accessory's; the next save aligns them. */
  storesDiffer: boolean
}

const DEFAULT_RADIUS_M = 120

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function homeOf(reply: unknown): HomeLocation {
  const data = (reply && typeof reply === "object" ? reply : {}) as Record<string, unknown>
  return { lat: num(data.home_lat), lon: num(data.home_lon), radiusM: num(data.home_radius_m) ?? DEFAULT_RADIUS_M }
}

function sameHome(a: HomeLocation, b: HomeLocation): boolean {
  const close = (x: number | null, y: number | null) => (x === null || y === null ? x === y : Math.abs(x - y) <= 1e-6)
  return close(a.lat, b.lat) && close(a.lon, b.lon) && Math.round(a.radiusM) === Math.round(b.radiusM)
}

/** Both stores, read together. Away Mode's copy is only compared, never shown. */
export async function readKeepAccessory(fetcher: typeof fetch = fetch): Promise<KeepAccessoryState> {
  const [keepAccessory, away] = await Promise.all([
    fetcher("/api/system/keep-accessory-config", { cache: "no-store" }).then((response) => {
      if (!response.ok) throw new Error("read failed")
      return response.json() as Promise<Record<string, unknown>>
    }),
    fetcher("/api/away-mode/config", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null),
  ])
  const home = homeOf(keepAccessory)
  return {
    enabled: !!keepAccessory.enabled,
    home,
    storesDiffer: away !== null && !sameHome(home, homeOf(away)),
  }
}

async function put(fetcher: typeof fetch, url: string, body: object): Promise<string | null> {
  try {
    const response = await fetcher(url, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
    if (response.ok) return null
    const reply = await response.json().catch(() => null) as { error?: unknown } | null
    return typeof reply?.error === "string" ? reply.error : "Couldn't save — the Pi rejected the change."
  } catch {
    return "Couldn't save — the Pi is unreachable."
  }
}

/**
 * Saves the home location to both stores: Keep Accessory first (it is the
 * one that can keep past Home charges under a name), then Away Mode.
 * Resolves to an error message, or null when both saved.
 */
export async function saveHomeLocation(home: HomeLocation, freezeAs: string | null, fetcher: typeof fetch = fetch): Promise<string | null> {
  if (home.lat === null || home.lon === null) return null
  const center = { home_lat: home.lat, home_lon: home.lon, home_radius_m: home.radiusM }
  const first = await put(fetcher, "/api/system/keep-accessory-config", freezeAs ? { ...center, freeze_home_as: freezeAs } : center)
  if (first) return first
  return put(fetcher, "/api/away-mode/config", center)
}

/** Turns Keep Accessory on or off; resolves to an error message or null. */
export function saveKeepAccessoryEnabled(enabled: boolean, fetcher: typeof fetch = fetch): Promise<string | null> {
  return put(fetcher, "/api/system/keep-accessory-config", { enabled })
}

/** Whether `next` moves the home away from what is saved. */
export function homeMoved(saved: HomeLocation, next: HomeLocation): boolean {
  if (next.lat === null || next.lon === null) return false
  return saved.lat === null || saved.lon === null || !sameHome(saved, next)
}

/** The Keep Accessory switch and the home location, as Settings shows them. */
export function useKeepAccessoryState() {
  const [state, setState] = useState<KeepAccessoryState | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    readKeepAccessory()
      .then((next) => { if (alive) setState(next) })
      .catch(() => { if (alive) setLoadError("Couldn't load Keep Accessory settings.") })
    return () => { alive = false }
  }, [])

  return { state, loadError, setState }
}
