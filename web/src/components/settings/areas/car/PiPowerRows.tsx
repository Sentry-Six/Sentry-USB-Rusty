import { useState } from "react"
import { Callout, RowButton, RowError, RowSwitch, SettingRow } from "@/components/settings/rows/SettingsRows"
import { configDraft, useConfigDraft, useSetting } from "@/lib/settings/configDraft"
import { methodPatch } from "./keepAwake"
import { saveKeepAccessoryEnabled, type KeepAccessoryState } from "./homeLocation"

const LABEL = "My Pi is powered from the 12V / cigarette-lighter outlet"

/** Keep Accessory: the 12V switch and the manual override, saved now. */
export function PiPowerRows({ state, loadError, onSaved }: {
  state: KeepAccessoryState | null
  loadError: string | null
  onSaved: (enabled: boolean) => void
}) {
  const { draft, stageMany } = useConfigDraft()
  const method = useSetting("_KEEP_AWAKE_METHOD")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [overrideBusy, setOverrideBusy] = useState(false)
  const [overrideMsg, setOverrideMsg] = useState<string | null>(null)
  const enabled = state?.enabled === true

  async function toggle(next: boolean) {
    setBusy(true)
    setError(null)
    const failure = await saveKeepAccessoryEnabled(next)
    setBusy(false)
    if (failure) {
      setError(failure)
      return
    }
    onSaved(next)
    void configDraft.load()
  }

  async function manual(on: boolean) {
    setOverrideBusy(true)
    setOverrideMsg(null)
    let ok: boolean
    try {
      const response = await fetch("/api/system/keep-accessory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ on }),
      })
      ok = response.ok
    } catch {
      ok = false
    }
    setOverrideBusy(false)
    setOverrideMsg(ok
      ? `Sent: Keep Accessory ${on ? "ON" : "OFF"}`
      : "Couldn't reach the car — it may be asleep. Try again once it's awake.")
  }

  // BLE must stay reachable to release accessory power after archiving.
  const keepAwakeWarning = enabled && method.ready && method.value !== "ble" && (
    <Callout tone="amber">
      <div className="space-y-2">
        <p>
          <b className="font-semibold">Set “While archiving” to Bluetooth too.</b> It keeps the car reachable over BLE
          through the archive so the Pi can power down cleanly at home. Without it, accessory power can stay stuck on
          at home (battery drain).
        </p>
        <RowButton onClick={() => stageMany(methodPatch("ble", draft))}>Use Bluetooth</RowButton>
      </div>
    </Callout>
  )

  return (
    <>
      <SettingRow id="car-keep-accessory" label={LABEL}
        hint="Enable only if your Pi runs off the 12V accessory outlet — NOT the glovebox USB (the car powers that itself during Sentry)."
        below={(keepAwakeWarning || error || loadError) && (
          <div className="space-y-2">
            {keepAwakeWarning}
            {(error || loadError) && <RowError>{error ?? loadError}</RowError>}
          </div>
        )}>
        <RowSwitch label={LABEL} checked={enabled} disabled={busy || state === null} onChange={(next) => void toggle(next)} />
      </SettingRow>
      {enabled && (
        <SettingRow id="car-keep-accessory-override" label="Keep Accessory Power"
          hint="The automatic home/away logic takes back over at its next check (about every 30s while the car's awake)."
          below={overrideMsg && <p className="t-xs" aria-live="polite">{overrideMsg}</p>}>
          <RowButton onClick={() => void manual(true)} disabled={overrideBusy}>Force ON now</RowButton>
          <RowButton onClick={() => void manual(false)} disabled={overrideBusy}>Force OFF now</RowButton>
        </SettingRow>
      )}
    </>
  )
}
