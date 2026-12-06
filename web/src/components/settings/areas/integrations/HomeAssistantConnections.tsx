import { useEffect, useRef, useState } from "react"
import { RowButton } from "@/components/settings/rows/SettingsRows"
import { connectionTime, type HomeAssistantConnection } from "@/components/settings/sections/homeAssistantConnections"

type Overview = {
  /** Whether this Sentry USB has a web login, which Home Assistant then signs in with. */
  auth_required: boolean
  connections: HomeAssistantConnection[]
}

const LOAD_ERROR = "Could not load the Home Assistant connections."

function overview(value: unknown): Overview {
  if (!value || typeof value !== "object") throw new Error(LOAD_ERROR)
  const data = value as Record<string, unknown>
  if (typeof data.auth_required !== "boolean" || !Array.isArray(data.connections)) throw new Error(LOAD_ERROR)
  const text = (field: unknown) => (typeof field === "string" && field ? field : null)
  const connections = data.connections.map((item) => {
    const connection = (item ?? {}) as Record<string, unknown>
    const id = text(connection.id)
    if (!id) throw new Error(LOAD_ERROR)
    return {
      id,
      name: text(connection.name) ?? "Home Assistant",
      created_at: text(connection.created_at),
      last_used_at: text(connection.last_used_at),
    }
  })
  return { auth_required: data.auth_required, connections }
}

/** The Home Assistants that have signed in, each with Revoke (and a yes before it). */
export function HomeAssistantConnections() {
  const [data, setData] = useState<Overview | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** The connection whose Revoke was pressed and waits for a yes. */
  const [confirming, setConfirming] = useState<string | null>(null)
  const [revoking, setRevoking] = useState<string | null>(null)
  /** Counts the loads asked for; Retry asks for another. */
  const [attempt, setAttempt] = useState(0)
  const mounted = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    let current = true
    fetch("/api/home-assistant")
      .then(async (response) => {
        if (!response.ok) throw new Error(LOAD_ERROR)
        const loaded = overview(await response.json())
        if (current) setData(loaded)
      })
      .catch(() => { if (current) setLoadError(LOAD_ERROR) })
    return () => { current = false }
  }, [attempt])

  async function revoke(connection: HomeAssistantConnection) {
    if (revoking) return
    setRevoking(connection.id)
    setError(null)
    try {
      const response = await fetch(`/api/home-assistant/connections/${encodeURIComponent(connection.id)}`, { method: "DELETE" })
      // Already gone is as good as revoked.
      if (!response.ok && response.status !== 404) throw new Error()
      if (!mounted.current) return
      setData((previous) => previous && { ...previous, connections: previous.connections.filter((c) => c.id !== connection.id) })
    } catch {
      if (mounted.current) setError(`Could not revoke ${connection.name}. Try again.`)
    } finally {
      if (mounted.current) {
        setRevoking(null)
        setConfirming(null)
      }
    }
  }

  if (!data) {
    if (!loadError) return null
    return (
      <p role="alert" className="text-xs text-rose-300">
        {loadError}{" "}
        <button type="button" className="text-blue-400" onClick={() => { setLoadError(null); setAttempt((count) => count + 1) }}>Retry</button>
      </p>
    )
  }

  if (!data.connections.length) {
    return (
      <p className="t-xs">
        {data.auth_required
          ? "No Home Assistant has signed in yet."
          : "This Sentry USB has no web login, so Home Assistant reads its status without signing in."}
      </p>
    )
  }

  return (
    <div className="space-y-2">
      {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
      <ul className="divide-y divide-white/[0.06] overflow-hidden rounded-[10px] border border-white/[0.06]">
        {data.connections.map((connection) => {
          const created = connectionTime(connection.created_at)
          const lastUsed = connectionTime(connection.last_used_at)
          return (
            <li key={connection.id} className="px-3 py-2">
              <div className="flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-slate-200">{connection.name}</div>
                  <div className="t-xs">
                    {created ? `Signed in ${created}` : "Signed in"} · {lastUsed ? `Last used ${lastUsed}` : "Not used yet"}
                  </div>
                </div>
                {confirming !== connection.id && (
                  <RowButton kind="danger" aria-label={`Revoke ${connection.name}`} disabled={revoking !== null}
                    onClick={() => { setError(null); setConfirming(connection.id) }}>
                    Revoke
                  </RowButton>
                )}
              </div>
              {confirming === connection.id && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <p className="w-full text-xs text-slate-400">
                    Revoke {connection.name}? It stops getting this Sentry USB's status until it signs in again.
                  </p>
                  <RowButton kind="destructive" disabled={revoking !== null} onClick={() => { void revoke(connection) }}>
                    {revoking === connection.id ? "Revoking..." : "Yes, revoke"}
                  </RowButton>
                  <RowButton disabled={revoking !== null} onClick={() => setConfirming(null)}>Cancel</RowButton>
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
