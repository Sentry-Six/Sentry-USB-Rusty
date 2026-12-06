import { useEffect, useRef, useState } from "react"
import { HomeIcon } from "@/components/icons"
import { PrefCard } from "@/components/settings/PrefCard"
import { connectionTime } from "./homeAssistantConnections"

export type HomeAssistantConnection = {
  id: string
  name: string
  /** RFC 3339. */
  created_at: string | null
  last_used_at: string | null
}

type Overview = {
  /** The wizard's toggle. Off: this card isn't shown. */
  enabled: boolean
  /** Whether this Sentry USB has a web login, which Home Assistant then signs in with. */
  auth_required: boolean
  connections: HomeAssistantConnection[]
}

const LOAD_ERROR = "Could not load the Home Assistant connections."

function overview(value: unknown): Overview {
  if (!value || typeof value !== "object") throw new Error(LOAD_ERROR)
  const data = value as Record<string, unknown>
  if (typeof data.enabled !== "boolean" || typeof data.auth_required !== "boolean" || !Array.isArray(data.connections)) {
    throw new Error(LOAD_ERROR)
  }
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
  return { enabled: data.enabled, auth_required: data.auth_required, connections }
}

async function fetchOverview(): Promise<Overview> {
  const response = await fetch("/api/home-assistant")
  if (!response.ok) throw new Error(LOAD_ERROR)
  return overview(await response.json())
}

/**
 * Settings card for the Home Assistant integration: whether Home Assistant
 * has to sign in, and the connections that exist, each with a Revoke button.
 * Turning the integration on or off is the Setup Wizard's job; while it is
 * off there is nothing to show here.
 */
export function HomeAssistantSection() {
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
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    let current = true
    fetchOverview()
      .then((loaded) => {
        if (current) setData(loaded)
      })
      .catch(() => {
        if (current) setLoadError(LOAD_ERROR)
      })
    return () => {
      current = false
    }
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
    // Nothing to show before the first answer, and only the error after a failed one.
    if (!loadError) return null
    return (
      <PrefCard icon={<HomeIcon className="h-3.5 w-3.5" />} halo="accent" title="Home Assistant">
        <p role="alert" className="text-xs text-rose-300">
          {loadError}{" "}
          <button type="button" className="text-blue-400" onClick={() => { setLoadError(null); setAttempt((count) => count + 1) }}>Retry</button>
        </p>
      </PrefCard>
    )
  }
  if (!data.enabled) return null

  return (
    <PrefCard icon={<HomeIcon className="h-3.5 w-3.5" />} halo="accent" title="Home Assistant">
      <p className="t-xs">
        {data.auth_required
          ? "Home Assistant signs in with this Sentry USB's web username and password when you add it. Each sign-in is listed here."
          : "This Sentry USB has no web login, so Home Assistant reads its status without signing in."}
      </p>
      {error && <p role="alert" className="text-xs text-red-400">{error}</p>}

      {data.connections.length > 0 ? (
        <div className="space-y-2">
          <p className="section-label">Connections</p>
          {data.connections.map((connection) => {
            const created = connectionTime(connection.created_at)
            const lastUsed = connectionTime(connection.last_used_at)
            return (
              <div key={connection.id} className="rounded-xl border border-white/5 bg-white/[0.02] px-3 py-2.5">
                <div className="flex items-center gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm text-slate-300">{connection.name}</div>
                    <div className="t-xs">
                      {created ? `Signed in ${created}` : "Signed in"} · {lastUsed ? `Last used ${lastUsed}` : "Not used yet"}
                    </div>
                  </div>
                  {confirming !== connection.id && (
                    <button
                      type="button"
                      aria-label={`Revoke ${connection.name}`}
                      disabled={revoking !== null}
                      onClick={() => { setError(null); setConfirming(connection.id) }}
                      className="text-xs text-red-400/60 transition-colors hover:text-red-400 disabled:opacity-50"
                    >
                      Revoke
                    </button>
                  )}
                </div>
                {confirming === connection.id && (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <p className="w-full text-xs text-slate-400">
                      Revoke {connection.name}? It stops getting this Sentry USB's status until it signs in again.
                    </p>
                    <button
                      type="button"
                      disabled={revoking !== null}
                      onClick={() => { void revoke(connection) }}
                      className="rounded-lg bg-red-500/15 px-3 py-1.5 text-xs font-medium text-red-400 transition-colors hover:bg-red-500/25 disabled:opacity-50"
                    >
                      {revoking === connection.id ? "Revoking..." : "Yes, revoke"}
                    </button>
                    <button
                      type="button"
                      disabled={revoking !== null}
                      onClick={() => setConfirming(null)}
                      className="rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:bg-white/10 disabled:opacity-50"
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      ) : data.auth_required && (
        <p className="text-xs text-slate-600">No Home Assistant has signed in yet.</p>
      )}
    </PrefCard>
  )
}
