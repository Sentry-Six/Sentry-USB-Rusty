import { useEffect, useState } from "react"
import { BlePairButton } from "@/components/settings/sections/BlePairButton"
import { RowError, RowSwitch, SettingRow, SettingsBlock } from "@/components/settings/rows/SettingsRows"
import { configDraft } from "@/lib/settings/configDraft"
import { wsClient } from "@/lib/ws"

/** Bluetooth car data on or off (`BLE_ENABLED`), saved now as the Pi's own switch does. */
function useBleTelemetry() {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    fetch("/api/system/ble-enabled")
      .then((response) => response.json())
      .then((data) => { if (alive) setEnabled(Boolean(data?.enabled)) })
      .catch(() => { if (alive) setEnabled(false) })
    return () => { alive = false }
  }, [])

  async function set(next: boolean): Promise<boolean> {
    setBusy(true)
    setError(null)
    try {
      const response = await fetch("/api/system/ble-enabled", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      })
      if (!response.ok) {
        const data = await response.json().catch(() => ({}))
        throw new Error(data.error || "Failed to update")
      }
      setEnabled(next)
      // The Pi wrote sentryusb.conf itself; read it back so the draft has it.
      void configDraft.load()
      return true
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Failed to update")
      return false
    } finally {
      setBusy(false)
    }
  }

  return { enabled, busy, error, set }
}

/**
 * Bluetooth car data and pairing. Pairing (VIN, Driver key, live data,
 * adapter picker, clock notice) stays the existing card: it reads whether
 * Bluetooth is on once, so it is remounted after the switch changes.
 */
export function BluetoothRows({ onTelemetryChange }: { onTelemetryChange?: (enabled: boolean | null) => void }) {
  const telemetry = useBleTelemetry()
  const [pairingKey, setPairingKey] = useState(0)

  useEffect(() => { onTelemetryChange?.(telemetry.enabled) }, [telemetry.enabled, onTelemetryChange])

  // Pairing saves the VIN to sentryusb.conf itself; read it back so the
  // keep-awake check sees it.
  useEffect(() => {
    const reload = () => { void configDraft.load() }
    const offStatus = wsClient.subscribe("ble_status", reload)
    const offInstall = wsClient.subscribe("ble_install_status", reload)
    return () => { offStatus(); offInstall() }
  }, [])

  return (
    <>
      <SettingRow id="car-ble-telemetry" label="Read car data over Bluetooth"
        below={telemetry.error && <RowError>{telemetry.error}</RowError>}>
        <RowSwitch label="Read car data over Bluetooth" checked={telemetry.enabled === true}
          disabled={telemetry.busy || telemetry.enabled === null}
          onChange={(next) => { void telemetry.set(next).then((ok) => { if (ok) setPairingKey((key) => key + 1) }) }} />
      </SettingRow>
      <SettingsBlock id="car-ble-pairing">
        {/* The pairing card, drawn flat inside the group's box. */}
        <div className="settings-flat -mt-px border-t border-white/[0.06]">
          <BlePairButton key={pairingKey} />
        </div>
      </SettingsBlock>
    </>
  )
}
