import { useEffect, useState } from "react"
import { HomeGeofencePicker } from "@/components/settings/HomeGeofencePicker"
import { RowButton, RowError, SettingRow } from "@/components/settings/rows/SettingsRows"
import { configDraft } from "@/lib/settings/configDraft"
import { homeMoved, saveHomeLocation, type HomeLocation, type KeepAccessoryState } from "./homeLocation"

async function carLocation(): Promise<{ lat: number; lon: number } | null> {
  try {
    const data = await fetch("/api/system/keep-accessory-gps").then((response) => response.json())
    return typeof data?.lat === "number" && typeof data?.lon === "number" ? { lat: data.lat, lon: data.lon } : null
  } catch {
    return null
  }
}

/**
 * The one home location editor: Keep Accessory, Away Mode and Charging all
 * use it. Nothing is saved until confirmed, because moving home can untag
 * past Home charges (the same guard Charging has).
 */
function HomeEditor({ saved, storesDiffer, onSaved, onClose }: {
  saved: HomeLocation
  storesDiffer: boolean
  onSaved: (home: HomeLocation) => void
  onClose: () => void
}) {
  const [draft, setDraft] = useState<HomeLocation>(saved)
  const [atRisk, setAtRisk] = useState<number | null>(null)
  const [gpsAvailable, setGpsAvailable] = useState(false)
  const [freezeTag, setFreezeTag] = useState("Old House")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    // Unknown history counts as at risk, so a failed read cannot skip the question.
    fetch("/api/charging/home-sessions")
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => { if (alive) setAtRisk(data && data.home_set ? data.count : data ? 0 : null) })
      .catch(() => { if (alive) setAtRisk(null) })
    void carLocation().then((fix) => { if (alive) setGpsAvailable(fix !== null) })
    return () => { alive = false }
  }, [])

  const moved = homeMoved(saved, draft)
  const risky = moved && (atRisk === null || atRisk > 0)
  const canSave = draft.lat !== null && draft.lon !== null && (moved || storesDiffer)

  async function commit(freezeAs: string | null) {
    setBusy(true)
    setError(null)
    const failure = await saveHomeLocation(draft, freezeAs)
    setBusy(false)
    if (failure) {
      setError(failure)
      return
    }
    onSaved(draft)
    void configDraft.load()
  }

  return (
    <div className="space-y-2.5">
      <HomeGeofencePicker
        values={{ homeLat: draft.lat, homeLon: draft.lon, radiusM: draft.radiusM }}
        onChange={(patch) => setDraft((current) => ({
          lat: patch.homeLat !== undefined ? patch.homeLat : current.lat,
          lon: patch.homeLon !== undefined ? patch.homeLon : current.lon,
          radiusM: patch.radiusM ?? current.radiusM,
        }))}
        onUseCurrentLocation={gpsAvailable ? carLocation : undefined}
      />

      {risky ? (
        <div className="space-y-2 rounded-[10px] border border-amber-400/30 bg-amber-400/[0.06] px-3 py-2.5 text-xs text-amber-200">
          <p>
            {atRisk === null
              ? "Some past charges may be tagged Home at your current location."
              : `${atRisk} past ${atRisk === 1 ? "charge is" : "charges are"} tagged Home at your current location.`}{" "}
            Any that end up outside the new area lose that tag, and with it any cost that came from your Home rate.
            Keep those under a name instead:
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <input value={freezeTag} onChange={(event) => setFreezeTag(event.target.value)} placeholder="Old House"
              aria-label="Name to keep the old home charges under"
              className="min-w-0 flex-1 rounded-md border border-white/10 bg-black/30 px-2 py-1 text-xs text-slate-200" />
            <RowButton kind="primary" disabled={busy || !freezeTag.trim()} onClick={() => void commit(freezeTag.trim())}>
              Keep &amp; move
            </RowButton>
          </div>
          <div className="flex flex-wrap gap-2">
            <RowButton disabled={busy} onClick={() => void commit(null)}>Move without keeping them</RowButton>
            <RowButton disabled={busy} onClick={onClose}>Cancel</RowButton>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap justify-end gap-2">
          <RowButton disabled={busy} onClick={onClose}>Cancel</RowButton>
          <RowButton kind="primary" disabled={busy || !canSave} onClick={() => void commit(null)}>Save home location</RowButton>
        </div>
      )}
      {error && <RowError>{error}</RowError>}
    </div>
  )
}

export function HomeLocationRow({ state, onSaved }: {
  state: KeepAccessoryState | null
  onSaved: (home: HomeLocation) => void
}) {
  const [editing, setEditing] = useState(false)
  const home = state?.home
  const set = home && home.lat !== null && home.lon !== null
  return (
    <SettingRow id="car-home-location" label="Home location"
      below={editing && state && (
        <HomeEditor saved={state.home} storesDiffer={state.storesDiffer} onClose={() => setEditing(false)}
          onSaved={(next) => { onSaved(next); setEditing(false) }} />
      )}>
      {home && (
        <span className="text-right text-sm text-slate-300">
          {set ? "Set" : "Not set"}
          {set && <small className="block text-[11px] text-slate-500">radius {Math.round(home.radiusM)} m</small>}
        </span>
      )}
      {!editing && <RowButton disabled={!state} onClick={() => setEditing(true)}>Edit on map</RowButton>}
    </SettingRow>
  )
}
