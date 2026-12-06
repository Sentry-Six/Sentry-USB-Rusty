import { useCallback, useEffect, useRef, useState } from "react"
import { BluetoothRows } from "@/components/settings/areas/car/BluetoothRows"
import { HomeLocationRow } from "@/components/settings/areas/car/HomeLocationRow"
import { KeepAwakeRows, WebAppKeepAwakeRow } from "@/components/settings/areas/car/KeepAwakeRows"
import { PiPowerRows } from "@/components/settings/areas/car/PiPowerRows"
import { useKeepAccessoryState } from "@/components/settings/areas/car/homeLocation"
import { AreaActions, RowButton, SettingsGroup } from "@/components/settings/rows/SettingsRows"

/** "Poll car now": asks the Bluetooth sampler for a fresh reading. */
function PollCarNow({ telemetry }: { telemetry: boolean | null }) {
  const [sent, setSent] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

  async function poll() {
    try {
      const response = await fetch("/api/system/ble-force-poll", { method: "POST" })
      if (!response.ok) return
      setSent(true)
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => setSent(false), 3000)
    } catch { /* the next sample shows whether it worked */ }
  }

  return (
    <AreaActions>
      <RowButton disabled={telemetry !== true || sent} onClick={() => void poll()}>{sent ? "Poll sent" : "Poll car now"}</RowButton>
    </AreaActions>
  )
}

export default function CarArea() {
  const [telemetry, setTelemetry] = useState<boolean | null>(null)
  const onTelemetryChange = useCallback((enabled: boolean | null) => setTelemetry(enabled), [])
  const keepAccessory = useKeepAccessoryState()
  const { setState } = keepAccessory

  return (
    <>
      <PollCarNow telemetry={telemetry} />
      <SettingsGroup title="Bluetooth">
        <BluetoothRows onTelemetryChange={onTelemetryChange} />
      </SettingsGroup>
      <SettingsGroup title="Keep the car awake">
        <KeepAwakeRows />
        <WebAppKeepAwakeRow />
      </SettingsGroup>
      <SettingsGroup title="Pi power">
        <PiPowerRows state={keepAccessory.state} loadError={keepAccessory.loadError}
          onSaved={(enabled) => setState((current) => (current ? { ...current, enabled } : current))} />
      </SettingsGroup>
      <SettingsGroup title="Home">
        <HomeLocationRow state={keepAccessory.state}
          onSaved={(home) => setState((current) => (current ? { ...current, home, storesDiffer: false } : current))} />
      </SettingsGroup>
    </>
  )
}
