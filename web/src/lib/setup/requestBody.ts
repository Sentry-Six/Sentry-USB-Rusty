import { HOME_ASSISTANT_SETTING, homeAssistantEnabled } from "./homeAssistant"
import { requiredByProvider } from "./notificationFields"
import type { SetupFormData } from "./types"

export const SIZE_FIELDS = new Set(["CAM_SIZE", "MUSIC_SIZE", "LIGHTSHOW_SIZE", "BOOMBOX_SIZE", "INCREASE_ROOT_SIZE"])

export const THRESHOLD_FIELDS = new Set(["TEMPERATURE_WARNING", "TEMPERATURE_CAUTION"])

/**
 * A temperature threshold as the config file holds it, in thousandths of a
 * degree Celsius. The editors hand over degrees with one decimal ("68.0");
 * a value already read from the file is a whole number of thousandths
 * ("68000", "65500") and is left alone.
 */
export function thresholdForFile(value: string): string {
  const num = parseFloat(value)
  if (isNaN(num)) return value
  const alreadyThousandths = /^-?\d+$/.test(value.trim()) && Math.abs(num) >= 1000
  return alreadyThousandths ? value : String(Math.round(num * 1000))
}

/**
 * The body for `PUT /api/setup/config` (and the preflight check): the
 * settings as the config file stores them.
 */
export function buildConfigBody(data: SetupFormData): Record<string, string> {
  const configData: Record<string, string> = Object.fromEntries(
    Object.entries(data)
      .filter(([k, v]) => !k.startsWith("_") && v !== "")
      .map(([k, v]) => {
        if (SIZE_FIELDS.has(k) && /^\d+$/.test(v)) {
          // Safety net: if the user clicks Apply before SizeInput's
          // onBlur committed a unit suffix, fall back to G — matches
          // the dehumanize() behavior in disk_images.rs and the
          // sentryusb.conf.sample default neighborhood.
          return [k, v + "G"]
        }
        if (THRESHOLD_FIELDS.has(k)) return [k, thresholdForFile(v)]
        return [k, v]
      })
  )

  // Project notification field content → *_ENABLED at apply time so
  // checkboxes don't drift from the actual filled-in fields. Dropping
  // this in *_ENABLED form keeps the backend contract unchanged.
  for (const [enableField, fields] of Object.entries(requiredByProvider)) {
    configData[enableField] = fields.some((k) => (data[k] ?? "").trim() !== "") ? "true" : "false"
  }
  // Always written, so the saved config says which it is.
  configData[HOME_ASSISTANT_SETTING] = homeAssistantEnabled(data) ? "true" : "false"

  return configData
}
