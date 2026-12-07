/**
 * One read of every preference, shared. The sidebar, the phone menu,
 * keep-awake, the holiday theme and Settings each need a key or two when a
 * page loads; asked for separately that was seven requests, which the Pi
 * answers one after another. Reads that start within a few seconds of each
 * other share one request for the whole map.
 */
const SHARE_MS = 3000

let shared: { request: Promise<Record<string, unknown>>; at: number } | null = null

/** Every preference as the Pi holds it. Rejects when the Pi can't be read. */
export function readAllPreferences(): Promise<Record<string, unknown>> {
  if (shared && Date.now() - shared.at < SHARE_MS) return shared.request
  const request = fetch("/api/config/preference", { cache: "no-store" }).then(async (response) => {
    if (!response.ok) throw new Error(`Request failed (${response.status}). Try again.`)
    const data: unknown = await response.json()
    return data && typeof data === "object" ? data as Record<string, unknown> : {}
  })
  const entry = { request, at: Date.now() }
  shared = entry
  // A failed read is not kept: the next caller asks again.
  request.catch(() => { if (shared === entry) shared = null })
  return request
}

/** One preference's value, or null when it has none. */
export async function readPreference(key: string): Promise<unknown> {
  return (await readAllPreferences())[key] ?? null
}

/** Call after saving a preference, so the next read asks the Pi again. */
export function preferencesChanged(): void {
  shared = null
}
