import { useState } from "react"
import { Callout, RowSwitch, SettingRow, SettingsGroup } from "@/components/settings/rows/SettingsRows"
import { useConfigDraft, useSetting } from "@/lib/settings/configDraft"

/** "false", or nothing when the file has never held the key: either way off, with no change to list. */
function offFrom(saved: string): string {
  return saved === "true" ? "false" : saved
}

/**
 * The Pi 5's clock battery, with the setup wizard's acknowledgment for
 * trickle charging: turning the switch on only asks; trickle charging is on
 * once the box under it is ticked.
 */
export function ClockBattery() {
  const battery = useSetting("RTC_BATTERY_ENABLED")
  const trickle = useSetting("RTC_TRICKLE_CHARGE")
  const { stageMany } = useConfigDraft()
  // The wizard's _RTC_TRICKLE_TOGGLE: the switch is on, the box not yet ticked.
  const [asking, setAsking] = useState(false)
  const batteryOn = battery.value === "true"
  const trickleOn = trickle.value === "true"

  function setBattery(on: boolean) {
    if (on) battery.set("true")
    else {
      // No battery, no charging.
      stageMany({ RTC_BATTERY_ENABLED: offFrom(battery.saved), RTC_TRICKLE_CHARGE: offFrom(trickle.saved) })
      setAsking(false)
    }
  }

  function setTrickleSwitch(on: boolean) {
    if (on) setAsking(true)
    else {
      trickle.set(offFrom(trickle.saved))
      setAsking(false)
    }
  }

  return (
    <SettingsGroup title="Clock battery">
      <SettingRow settingKey="RTC_BATTERY_ENABLED" label="Enable RTC Battery support"
        below={batteryOn && battery.saved !== "true" && (
          <Callout tone="amber" title="Hardware Required">
            You <strong>must</strong> have an RTC battery physically connected to the J5 header on your Raspberry Pi 5 before
            enabling this option. Without a battery installed, your Pi will lose accurate time on every power loss — worse
            than the default behavior.
          </Callout>
        )}>
        <RowSwitch label="Enable RTC Battery support" checked={batteryOn} disabled={!battery.ready} onChange={setBattery} />
      </SettingRow>
      {batteryOn && (
        <SettingRow settingKey="RTC_TRICKLE_CHARGE" label="Enable trickle charging"
          below={asking && (
            <Callout tone="red" title="Rechargeable Battery Required">
              Trickle charging is <strong>ONLY</strong> safe with rechargeable batteries (ML-2020, ML-2032, LIR2032). Using
              this with a standard non-rechargeable CR2032 battery may cause the battery to leak, rupture, or damage your
              Raspberry Pi.
              <label className="mt-2.5 flex cursor-pointer items-start gap-2 text-slate-300">
                <input type="checkbox" checked={trickleOn} className="mt-0.5 h-4 w-4 shrink-0 accent-red-500"
                  onChange={(event) => trickle.set(event.target.checked ? "true" : offFrom(trickle.saved))} />
                <span>
                  I confirm my RTC battery is rechargeable and accept all risk. Sentry-USB assumes no responsibility for
                  damage caused by enabling trickle charging with an incompatible battery.
                </span>
              </label>
            </Callout>
          )}>
          <RowSwitch label="Enable trickle charging" checked={trickleOn || asking} disabled={!trickle.ready} onChange={setTrickleSwitch} />
        </SettingRow>
      )}
    </SettingsGroup>
  )
}
