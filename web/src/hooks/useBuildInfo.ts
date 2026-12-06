import { useSyncExternalStore } from "react"

/** What `GET /api/system/version` says about the installed build. */
export interface BuildInfo {
  version: string | null
  /** A build handed to someone to try (a version ending in "d"), not a release. */
  developerBuild: boolean
  /** Four characters tying a developer build's screenshots to its Pi; null otherwise. */
  deviceMark: string | null
}

const UNKNOWN: BuildInfo = { version: null, developerBuild: false, deviceMark: null }

let info: BuildInfo = UNKNOWN
let requested = false
const listeners = new Set<() => void>()

/** The reply as the app reads it. A reply without `developer_build` falls back to the version's "d". */
export function readBuildInfo(data: unknown): BuildInfo {
  if (!data || typeof data !== "object") return UNKNOWN
  const reply = data as { version?: unknown; developer_build?: unknown; device_mark?: unknown }
  const version = typeof reply.version === "string" && reply.version.trim() ? reply.version.trim() : null
  const developerBuild = typeof reply.developer_build === "boolean" ? reply.developer_build : !!version && /\dd$/.test(version)
  const deviceMark = developerBuild && typeof reply.device_mark === "string" && reply.device_mark ? reply.device_mark : null
  return { version, developerBuild, deviceMark }
}

/** The words the developer-build watermark repeats. */
export function watermarkText(version: string | null, deviceMark: string | null): string {
  return ["DEVELOPER BUILD", "NOT FINAL", version, deviceMark].filter(Boolean).join(" · ")
}

function load() {
  if (requested) return
  requested = true
  fetch("/api/system/version", { cache: "no-store" })
    .then((response) => {
      if (!response.ok) throw new Error(String(response.status))
      return response.json()
    })
    .then((data) => {
      info = readBuildInfo(data)
      for (const listener of listeners) listener()
    })
    // Not known yet (signed out, offline): the next component to ask tries again.
    .catch(() => { requested = false })
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  load()
  return () => { listeners.delete(listener) }
}

/** The installed build, read once per page load and shared by everything that shows it. */
export function useBuildInfo(): BuildInfo {
  return useSyncExternalStore(subscribe, () => info, () => UNKNOWN)
}

/** For tests: forget the reply. */
export function resetBuildInfoForTests() {
  info = UNKNOWN
  requested = false
}
