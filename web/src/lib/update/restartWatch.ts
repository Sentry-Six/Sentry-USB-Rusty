/** What one look at a restarting Pi found. */
export interface RestartProbe {
  /** The Pi answers and is on a new boot. */
  back: boolean
  /** The version it now runs; missing when the browser is signed out. */
  version?: string
  /** It is back, but this browser's sign-in did not survive the restart. */
  signedOut?: boolean
}

interface ProbeOptions {
  timeoutMs?: number
  fetcher?: typeof fetch
}

/**
 * Looks once at whether the Pi is back from the restart that follows an
 * update. `/api/setup/status` answers without a login, so a new boot is seen
 * even when the browser has been signed out; the version check needs the
 * login. Every request is bounded: one sent while the Pi is down can
 * otherwise hang for many seconds and hold up the ones behind it.
 */
export async function probeRestart(
  preBootId: string | null,
  { timeoutMs = 2500, fetcher = fetch }: ProbeOptions = {},
): Promise<RestartProbe> {
  try {
    const status = await fetcher("/api/setup/status", { cache: "no-store", signal: AbortSignal.timeout(timeoutMs) })
    if (!status.ok) return { back: false }
    const bootId = (await status.json())?.boot_id
    if (!preBootId || typeof bootId !== "string" || !bootId || bootId === preBootId) return { back: false }
    const version = await fetcher("/api/system/version", { cache: "no-store", signal: AbortSignal.timeout(timeoutMs) })
    if (version.status === 401) return { back: true, signedOut: true }
    if (!version.ok) return { back: false }
    return { back: true, version: String((await version.json())?.version || "").trim() }
  } catch {
    return { back: false }
  }
}

/**
 * Calls `probe` again and again, one at a time, until `done` returns true
 * for a result. Returns the function that stops it.
 */
export function pollRestart(
  probe: () => Promise<RestartProbe>,
  done: (result: RestartProbe) => boolean,
  intervalMs = 1500,
): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null
  const run = async () => {
    const result = await probe()
    if (stopped) return
    if (done(result)) {
      stopped = true
      return
    }
    timer = setTimeout(run, intervalMs)
  }
  void run()
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}
