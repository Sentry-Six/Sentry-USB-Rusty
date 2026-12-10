import { useCallback, useEffect, useState } from "react"
import { wsClient } from "@/lib/ws"

export interface PendingPackage {
  name: string
  from: string
  to: string
  /** Kernel, device firmware or boot firmware. */
  boot: boolean
}

export interface PackagesStatus {
  supported: boolean
  state: "idle" | "checking" | "installing" | "restart_needed" | "failed"
  message: string
  progress: number
  checked_at: number
  pending: PendingPackage[]
}

export interface SystemPackages {
  status: PackagesStatus | null
  busy: boolean
  error: string | null
  check: () => Promise<void>
  install: (includeBoot: boolean) => Promise<void>
  restart: () => Promise<void>
  restarting: boolean
}

async function post(url: string, body?: unknown): Promise<void> {
  const response = await fetch(url, {
    method: "POST",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  if (response.ok) return
  const data: { error?: string } = await response.json().catch(() => ({}))
  throw new Error(data.error || `Request failed (${response.status}).`)
}

/** Operating-system packages: what is waiting, and the check and install that act on it. */
export function useSystemPackages(): SystemPackages {
  const [status, setStatus] = useState<PackagesStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [restarting, setRestarting] = useState(false)

  const refresh = useCallback(() => {
    fetch("/api/system/packages")
      .then((response) => response.ok ? response.json() : null)
      .then((data: PackagesStatus | null) => { if (data) setStatus(data) })
      .catch(() => { /* the next poll or message tries again */ })
  }, [])

  useEffect(() => {
    refresh()
    return wsClient.subscribe("system_packages_status", (data: unknown) => {
      setStatus((old) => ({ supported: old?.supported ?? true, ...(data as Omit<PackagesStatus, "supported">) }))
    })
  }, [refresh])

  const busy = status?.state === "checking" || status?.state === "installing"

  // Services restart during an install and can drop the live connection.
  useEffect(() => {
    if (!busy) return
    const timer = window.setInterval(refresh, 3000)
    return () => window.clearInterval(timer)
  }, [busy, refresh])

  const run = useCallback(async (action: () => Promise<void>) => {
    setError(null)
    try {
      await action()
      refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed.")
    }
  }, [refresh])

  return {
    status,
    busy,
    error,
    restarting,
    check: () => run(() => post("/api/system/packages/check")),
    install: (includeBoot) => run(() => post("/api/system/packages/install", { include_boot: includeBoot })),
    restart: () => run(async () => { await post("/api/system/reboot"); setRestarting(true) }),
  }
}
