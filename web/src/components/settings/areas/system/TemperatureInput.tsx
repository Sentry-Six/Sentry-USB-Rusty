import { useState } from "react"
import { useSetting } from "@/lib/settings/configDraft"
import { RowInput } from "@/components/settings/rows/RowControls"

/** A stored threshold (°C, or thousandths of a degree as the file holds it) in the display unit. */
function toDisplay(raw: string, fahrenheit: boolean): string {
  if (!raw) return ""
  let celsius = parseFloat(raw)
  if (isNaN(celsius)) return ""
  if (Math.abs(parseInt(raw)) >= 1000) celsius = parseInt(raw) / 1000
  return fahrenheit ? ((celsius * 9) / 5 + 32).toFixed(1) : celsius.toFixed(1)
}

/** The same temperature, whichever way it is written. */
function sameTemperature(celsius: string, stored: string): boolean {
  const saved = parseFloat(stored)
  if (isNaN(saved)) return false
  const savedMilli = Math.abs(parseInt(stored)) >= 1000 ? parseInt(stored) : Math.round(saved * 1000)
  return Math.round(parseFloat(celsius) * 1000) === savedMilli
}

/**
 * A temperature threshold, typed in the Pi-temperature unit and staged as
 * the setup wizard stages it: degrees Celsius with one decimal, which the
 * setup run writes to the file in thousandths.
 */
export function TemperatureInput({ settingKey, label, fahrenheit }: { settingKey: string; label: string; fahrenheit: boolean }) {
  const setting = useSetting(settingKey)
  // What is being typed: the box shows it as is and only the converted
  // value is staged. Written again from the setting when the unit changes
  // or the setting changes from elsewhere (loaded, discarded).
  const [shown, setShown] = useState(() => ({ fahrenheit, value: setting.value, text: toDisplay(setting.value, fahrenheit) }))
  if (shown.fahrenheit !== fahrenheit || shown.value !== setting.value) {
    setShown({ fahrenheit, value: setting.value, text: toDisplay(setting.value, fahrenheit) })
  }

  function change(raw: string) {
    // Digits, one decimal point and a leading minus.
    const next = raw.replace(/[^0-9.-]/g, "")
    let value: string
    if (next === "" || next === "-" || next === "." || next === "-.") {
      value = ""
    } else {
      const number = parseFloat(next)
      if (isNaN(number)) {
        setShown({ ...shown, text: next })
        return
      }
      value = (fahrenheit ? ((number - 32) * 5) / 9 : number).toFixed(1)
      // Unchanged from the Pi's value: keep its own form, so nothing is listed as changed.
      if (sameTemperature(value, setting.saved)) value = setting.saved
    }
    setShown({ fahrenheit, value, text: next })
    setting.set(value)
  }

  return (
    <RowInput small inputMode="decimal" aria-label={label} value={shown.text} disabled={!setting.ready}
      placeholder={settingKey === "TEMPERATURE_WARNING" ? (fahrenheit ? "154.4" : "68.0") : (fahrenheit ? "131.0" : "55.0")}
      suffix={fahrenheit ? "°F" : "°C"} onChange={(event) => change(event.target.value)} />
  )
}
