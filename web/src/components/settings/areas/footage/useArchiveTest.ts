import { useEffect, useState } from "react"
import type { SetupFormData } from "@/lib/setup/types"
import { wsClient } from "@/lib/ws"

// Test connection and Find shares, as the setup wizard's Archive step runs
// them.

/** One folder the NAS shares, as returned by /api/setup/find-shares. */
export interface FoundShare {
  path: string
  /** Who the NAS shares it with, as the NAS reports it. */
  clients: string
  /** null when the Pi could not tell whether the list includes it. */
  allowed: boolean | null
}

export interface ShareSearch {
  /** The server and NFS version that were asked; results for another are stale. */
  server: string
  version: string
  shares: FoundShare[]
  piAddress: string | null
  error: string | null
}

export interface TestResult {
  success: boolean
  error?: string
}

export function useArchiveTest() {
  const [testing, setTesting] = useState(false)
  const [finding, setFinding] = useState(false)
  const [stage, setStage] = useState<string | null>(null)
  const [result, setResult] = useState<TestResult | null>(null)
  const [shareSearch, setShareSearch] = useState<ShareSearch | null>(null)
  const busy = testing || finding

  // The Pi reports the slow stages (installing nfs-common or cifs-utils,
  // probing the mount) while either runs.
  useEffect(() => {
    if (!busy) return
    let cancelled = false
    const unsubscribe = wsClient.subscribe("archive_test_status", (data: unknown) => {
      if (cancelled) return
      const message = (data ?? {}) as { stage?: string; package?: string }
      if (message.stage === "installing") setStage(`Installing ${message.package ?? "package"}...`)
      else if (message.stage === "testing") setStage("Probing mount...")
    })
    return () => { cancelled = true; unsubscribe() }
  }, [busy])

  async function test(config: SetupFormData) {
    setTesting(true)
    setStage(null)
    setResult(null)
    try {
      const response = await fetch("/api/setup/test-archive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(config),
      })
      setResult(await response.json())
    } catch {
      setResult({ success: false, error: "Unable to connect to device" })
    }
    setTesting(false)
    setStage(null)
  }

  async function findShares(server: string, version: string) {
    setFinding(true)
    setStage(null)
    setShareSearch(null)
    let found: ShareSearch
    try {
      // Only the server and version are needed; the other fields stay in the browser.
      const response = await fetch("/api/setup/find-shares", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ARCHIVE_SYSTEM: "nfs", ARCHIVE_SERVER: server, NFS_VERSION: version }),
      })
      const reply = await response.json()
      found = {
        server,
        version,
        shares: Array.isArray(reply.shares) ? reply.shares : [],
        piAddress: reply.pi_address ?? null,
        error: reply.error ?? (response.ok ? null : "Couldn't get the list of shares from your NAS"),
      }
    } catch {
      found = { server, version, shares: [], piAddress: null, error: "Unable to connect to device" }
    }
    setShareSearch(found)
    setFinding(false)
    setStage(null)
  }

  return {
    testing, finding, busy, stage, result, shareSearch, test, findShares,
    /** Forgets the last result, after a change that makes it stale. */
    clearResult: () => setResult(null),
    clearShares: () => setShareSearch(null),
  }
}

export type ArchiveTest = ReturnType<typeof useArchiveTest>
