import { buildConfigBody } from "./requestBody"
import { preferencesChanged } from "@/lib/preferences"
import type { SetupFormData } from "./types"

export type ApplyOutcome =
  /** The config is saved and the setup run has started. */
  | { status: "started" }
  /** The config is saved; the setup run happens when the Pi next starts. */
  | { status: "pending" }
  /** The proposed drive sizes do not fit; nothing was saved. `message` is the server's text. */
  | { status: "space"; message: string }
  | { status: "error"; message: string }

function putPreference(key: string, value: string): Promise<unknown> {
  return fetch("/api/config/preference", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key, value }),
  }).then(() => preferencesChanged()).catch(() => {}) // best-effort
}

/**
 * Asks the Pi whether the proposed drive sizes fit on the backingfiles
 * partition (after a 10% safety reserve capped at 2-10 GB, matching
 * disk_images::available_space_kb). Resolves to the server's rejection
 * text, or `null` when they fit or it could not be checked: on a fresh
 * install where /backingfiles isn't mounted yet the server returns
 * checked=false, and a network blip is left for the real apply to surface.
 * `configData` is the body `buildConfigBody` makes.
 */
export async function preflightSetup(configData: Record<string, string>): Promise<string | null> {
  try {
    const pfRes = await fetch("/api/setup/preflight", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(configData),
    })
    if (!pfRes.ok) return null
    const pf = await pfRes.json()
    return pf?.ok === false && pf?.error ? String(pf.error) : null
  } catch {
    return null
  }
}

/**
 * Saves the settings and starts a setup run: the free-space preflight (a
 * rejection is returned for the caller to show with a link to snapshot
 * management, never left to wedge the run mid-setup), the
 * config save, the preference saves, then the run itself. `onConfigSaved`
 * fires once the config is on the Pi and the run is about to start.
 * With `when` "restart" the run is left for the next time the Pi starts.
 */
export async function applySetup(
  dataToSave: SetupFormData, onConfigSaved?: () => void, when: "now" | "restart" = "now",
): Promise<ApplyOutcome> {
  try {
    const configData = buildConfigBody(dataToSave)

    const rejection = await preflightSetup(configData)
    if (rejection) return { status: "space", message: rejection }

    const res = await fetch("/api/setup/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(configData),
    })
    if (!res.ok) throw new Error("Failed to save configuration")

    // Save backup location preference (stored separately from config)
    if (dataToSave._BACKUP_LOCATION) await putPreference("backup_location", dataToSave._BACKUP_LOCATION)

    // Save Community Features prefs (Wraps / Lock Chimes opt-in)
    const communityPrefPuts: Promise<unknown>[] = []
    if (dataToSave._community_wraps_enabled !== undefined) {
      communityPrefPuts.push(putPreference("community_wraps_enabled",
        dataToSave._community_wraps_enabled === "true" ? "enabled" : "disabled"))
    }
    if (dataToSave._community_chimes_enabled !== undefined) {
      communityPrefPuts.push(putPreference("community_chimes_enabled",
        dataToSave._community_chimes_enabled === "true" ? "enabled" : "disabled"))
    }
    if (communityPrefPuts.length > 0) {
      await Promise.all(communityPrefPuts)
      window.dispatchEvent(new CustomEvent("community-prefs-changed"))
    }

    if (when === "restart") {
      const laterRes = await fetch("/api/setup/run-on-restart", { method: "POST" })
      if (!laterRes.ok) {
        const err = await laterRes.json().catch(() => ({}))
        throw new Error(err.error || "Failed to save the pending restart")
      }
      return { status: "pending" }
    }

    onConfigSaved?.()

    const runRes = await fetch("/api/setup/run", { method: "POST" })
    if (!runRes.ok) {
      const err = await runRes.json()
      throw new Error(err.error || "Failed to start setup")
    }
    return { status: "started" }
  } catch (err) {
    return { status: "error", message: err instanceof Error ? err.message : "Unknown error" }
  }
}
