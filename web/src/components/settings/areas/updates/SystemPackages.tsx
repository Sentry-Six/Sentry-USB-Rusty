import { useState } from "react"
import { ProgressActivityIcon } from "@/components/icons"
import { RowButton, RowError, RowSwitch, SettingRow, SettingsGroup } from "@/components/settings/rows/SettingsRows"
import { useSystemPackages } from "@/components/settings/areas/updates/useSystemPackages"

function count(n: number, word: string) {
  return `${n} ${word}${n === 1 ? "" : "s"}`
}

/** Operating-system package updates. Renders nothing on a system without apt. */
export function SystemPackages() {
  const packages = useSystemPackages()
  const [includeBoot, setIncludeBoot] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const { status, busy } = packages
  if (!status?.supported) return null

  const boot = status.pending.filter((p) => p.boot)
  const regular = status.pending.length - boot.length
  const chosen = includeBoot ? status.pending.length : regular
  const checked = status.checked_at > 0
  const installing = status.state === "installing"
  const restartNeeded = status.state === "restart_needed"

  const summary = restartNeeded || installing ? status.message
    : status.state === "checking" ? "Checking"
      : !checked ? undefined
        : status.pending.length === 0 ? "Up to date"
          : boot.length ? `${count(regular, "update")} · ${boot.length} kernel & firmware` : count(regular, "update")
  const failure = packages.error ?? (status.state === "failed" ? status.message : null)

  return (
    <SettingsGroup title="Operating system">
      <SettingRow id="system_packages" label="Raspberry Pi OS packages" hint={summary}
        below={<>
          {installing && (
            <div className="h-1 overflow-hidden rounded-full bg-white/10" role="progressbar" aria-valuenow={status.progress} aria-valuemin={0} aria-valuemax={100}>
              <div className="h-full rounded-full bg-blue-500 transition-[width]" style={{ width: `${status.progress}%` }} />
            </div>
          )}
          {failure && <RowError>{failure}</RowError>}
        </>}>
        {restartNeeded ? (
          <RowButton kind="solid" disabled={packages.restarting} onClick={() => { void packages.restart() }}>
            {packages.restarting ? "Restarting" : "Restart Pi"}
          </RowButton>
        ) : (
          <>
            <RowButton disabled={busy} onClick={() => { setConfirming(false); void packages.check() }}>
              {status.state === "checking" ? <><ProgressActivityIcon className="h-3.5 w-3.5 animate-spin" /> Checking</> : "Check"}
            </RowButton>
            {checked && chosen > 0 && (
              <RowButton kind={confirming ? "destructive" : "solid"} disabled={busy}
                onClick={() => {
                  if (!confirming) { setConfirming(true); return }
                  setConfirming(false)
                  void packages.install(includeBoot)
                }}>
                {installing ? <><ProgressActivityIcon className="h-3.5 w-3.5 animate-spin" /> Installing</>
                  : confirming ? `Install ${chosen} and restart?` : `Install ${chosen}`}
              </RowButton>
            )}
          </>
        )}
      </SettingRow>
      {!restartNeeded && checked && boot.length > 0 && (
        <SettingRow id="system_packages" label="Include kernel & firmware"
          hint="A bad one can stop the Pi from starting. Sentry USB's Wi-Fi firmware is kept.">
          <RowSwitch label="Include kernel & firmware" checked={includeBoot} disabled={busy}
            onChange={(next) => { setIncludeBoot(next); setConfirming(false) }} />
        </SettingRow>
      )}
    </SettingsGroup>
  )
}
