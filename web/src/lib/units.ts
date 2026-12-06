import { useSyncExternalStore } from "react"
import { DEFAULT_TIRE_BANDS, TIRE_BANDS_KEY, formatTireBands, parseTireBands, type TireBands } from "@/lib/tireBands"

// Shared setup preferences. Distance, pressure, and dashboard temperature move
// together; the system-temperature preference remains independent.
export type UnitState = {
  tempF: boolean // TEMPERATURE_UNIT === "F"
  systemTempF: boolean // SYSTEM_TEMPERATURE_UNIT === "F"
  km: boolean // DRIVE_MAP_UNIT === "km"
  pressureBar: boolean // PRESSURE_UNIT === "bar"
  tireBands: TireBands // TIRE_PSI_BANDS, in PSI
  loaded: boolean
}

// Unset unit keys inherit the temperature system to avoid mixed defaults.
let state: UnitState = {
  tempF: false,
  systemTempF: false,
  km: true,
  pressureBar: true,
  tireBands: DEFAULT_TIRE_BANDS,
  loaded: false,
}
const listeners = new Set<() => void>()
let loading = false

function snapshot(): UnitState {
  return state
}

function set(patch: Partial<UnitState>) {
  state = { ...state, ...patch }
  for (const l of listeners) l()
}

function readActive(entry: unknown): string | null {
  if (entry == null) return null
  if (typeof entry === "string") return entry
  const e = entry as { value: string; active: boolean }
  return e.active ? e.value : null
}

async function load() {
  if (loading) return
  loading = true
  try {
    // Never from the browser cache: the Pi lets this reply be reused for 30 s.
    const res = await fetch("/api/setup/config", { cache: "no-store" })
    const cfg = res.ok ? await res.json() : {}
    const t = readActive(cfg.TEMPERATURE_UNIT)
    const s = readActive(cfg.SYSTEM_TEMPERATURE_UNIT)
    const d = readActive(cfg.DRIVE_MAP_UNIT)
    const p = readActive(cfg.PRESSURE_UNIT)
    const bands = readActive(cfg[TIRE_BANDS_KEY])
    // Temperature anchors any missing unit preferences.
    const tempF = t != null ? t === "F" : state.tempF
    const metric = !tempF
    set({
      tempF,
      systemTempF: s != null ? s === "F" : tempF,
      km: d != null ? d === "km" : metric,
      pressureBar: p != null ? p === "bar" : metric,
      tireBands: parseTireBands(bands),
      loaded: true,
    })
  } catch {
    set({ loaded: true })
  } finally {
    loading = false
  }
}

// Refetch on the first mount so out-of-band config edits are observed.
function subscribe(cb: () => void): () => void {
  const wasEmpty = listeners.size === 0
  listeners.add(cb)
  if (wasEmpty) void load()
  return () => {
    listeners.delete(cb)
  }
}

/** The sentryusb.conf keys this store mirrors. */
export const UNIT_KEYS: readonly string[] = ["TEMPERATURE_UNIT", "SYSTEM_TEMPERATURE_UNIT", "DRIVE_MAP_UNIT", "PRESSURE_UNIT", TIRE_BANDS_KEY]

/** Reads the units again after another part of the app has saved one of `UNIT_KEYS`. */
export function refreshUnits(): void {
  if (listeners.size > 0) void load()
}

// Apply updates optimistically and restore the prior snapshot on failure.
async function writeKeys(updates: Record<string, string>, optimistic: Partial<UnitState>): Promise<boolean> {
  const prev = state
  set(optimistic)
  try {
    // Fresh: the browser may hold a 30-second-old copy, and writing it back would undo a recent save.
    const res = await fetch("/api/setup/config", { cache: "no-store" })
    const cfg = res.ok ? await res.json() : {}
    for (const [k, v] of Object.entries(updates)) cfg[k] = { value: v, active: true }
    const flat: Record<string, string> = {}
    for (const [k, v] of Object.entries(cfg)) {
      if (typeof v === "string") {
        flat[k] = v
      } else {
        const e = v as { value: string; active: boolean }
        if (e?.active) flat[k] = e.value
      }
    }
    const put = await fetch("/api/setup/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(flat),
    })
    if (!put.ok) throw new Error("config save failed")
    return true
  } catch {
    set(prev)
    return false
  }
}

export function useUnits() {
  const s = useSyncExternalStore(subscribe, snapshot, snapshot)
  return {
    ...s,
    // The master switch updates dashboard temperature, distance, and pressure.
    isMetric: !s.tempF,
    setMetric: (metric: boolean) =>
      writeKeys(
        {
          TEMPERATURE_UNIT: metric ? "C" : "F",
          DRIVE_MAP_UNIT: metric ? "km" : "mi",
          PRESSURE_UNIT: metric ? "bar" : "psi",
        },
        { tempF: !metric, km: metric, pressureBar: metric },
      ),
    setTempF: (f: boolean) =>
      writeKeys({ TEMPERATURE_UNIT: f ? "F" : "C" }, { tempF: f }),
    setKm: (km: boolean) =>
      writeKeys({ DRIVE_MAP_UNIT: km ? "km" : "mi" }, { km }),
    setSystemTempF: (f: boolean) =>
      writeKeys({ SYSTEM_TEMPERATURE_UNIT: f ? "F" : "C" }, { systemTempF: f }),
    setPressureBar: (bar: boolean) =>
      writeKeys({ PRESSURE_UNIT: bar ? "bar" : "psi" }, { pressureBar: bar }),
    // An empty value restores the defaults.
    setTireBands: (bands: TireBands | null) =>
      writeKeys(
        { [TIRE_BANDS_KEY]: bands ? formatTireBands(bands) : "" },
        { tireBands: bands ?? DEFAULT_TIRE_BANDS },
      ),
  }
}
