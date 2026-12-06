import { useEffect, useState, type ReactNode } from "react"
import { SettingRow } from "@/components/settings/rows/SettingsRows"
import type { PiStatus } from "@/lib/api"
import { cn, formatBytes } from "@/lib/utils"

interface StorageHealth {
  state: string
  device: string | null
  fstype: string | null
}

// The labels the Repair Storage card uses.
const HEALTH: Record<string, { label: string; tone: string }> = {
  healthy: { label: "Healthy", tone: "bg-accent/15 text-accent" },
  unmounted: { label: "Not mounted", tone: "bg-amber-400/15 text-amber-300" },
  corrupt: { label: "Corrupt", tone: "bg-red-400/15 text-red-300" },
  missing_images: { label: "Images missing", tone: "bg-amber-400/15 text-amber-300" },
  not_repairable: { label: "Not repairable", tone: "bg-white/[0.06] text-slate-400" },
  no_external: { label: "No external drive", tone: "bg-white/[0.06] text-slate-400" },
  unknown: { label: "Unknown", tone: "bg-white/[0.06] text-slate-400" },
}

function Value({ children, small }: { children: ReactNode; small?: string | null }) {
  return (
    <span className="text-right text-[13px] font-medium text-slate-100">
      {children}
      {small && <small className="block text-[11px] font-normal text-slate-500">{small}</small>}
    </span>
  )
}

/** Space, snapshots and the footage drive's health. */
export function StorageSummary({ status }: { status: PiStatus | null }) {
  const [health, setHealth] = useState<StorageHealth | null>(null)
  useEffect(() => {
    let cancelled = false
    fetch("/api/storage/health")
      .then((response) => (response.ok ? response.json() : null))
      .then((data: StorageHealth | null) => { if (!cancelled && data && typeof data.state === "string") setHealth(data) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  const total = parseInt(status?.total_space ?? "")
  const free = parseInt(status?.free_space ?? "")
  const known = total > 0 && free >= 0
  const usedPct = known ? Math.round(((total - free) / total) * 100) : 0
  const snapshots = parseInt(status?.num_snapshots ?? "")
  const state = health ? HEALTH[health.state] ?? HEALTH.unknown : null

  return (
    <>
      <SettingRow id="storage-space" label="Space">
        {known && (
          <>
            <span className="h-1.5 w-[150px] max-w-full overflow-hidden rounded-full bg-white/[0.08]">
              <i className={cn("block h-full rounded-full", usedPct >= 90 ? "bg-amber-400" : "bg-accent")} style={{ width: `${usedPct}%` }} />
            </span>
            <Value small={`${formatBytes(free)} free`}>{usedPct}% used</Value>
          </>
        )}
      </SettingRow>
      <SettingRow id="storage-snapshots" label="Snapshots">
        {Number.isFinite(snapshots) && <Value>{snapshots} kept</Value>}
      </SettingRow>
      <SettingRow id="storage-health" label="Health">
        {health && state && (
          <Value small={[health.device, health.fstype?.toUpperCase()].filter(Boolean).join(" · ") || null}>
            <span className={cn("inline-flex items-center gap-[5px] whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] font-semibold", state.tone)}>
              <span className="h-1.5 w-1.5 rounded-full bg-current" />{state.label}
            </span>
          </Value>
        )}
      </SettingRow>
    </>
  )
}
