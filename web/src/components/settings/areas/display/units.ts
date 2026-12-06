import type { SetupFormData } from "@/lib/setup/types"

/** The display-unit keys, as lib/units.ts reads them. */
export type UnitKey = "TEMPERATURE_UNIT" | "DRIVE_MAP_UNIT" | "PRESSURE_UNIT" | "SYSTEM_TEMPERATURE_UNIT"

/**
 * Each unit as the app shows it, with lib/units.ts's defaults: an unset
 * distance or pressure follows the temperature system, and an unset Pi
 * temperature follows the temperature.
 */
export function resolvedUnits(data: SetupFormData): Record<UnitKey, string> {
  const fahrenheit = data.TEMPERATURE_UNIT === "F"
  return {
    TEMPERATURE_UNIT: fahrenheit ? "F" : "C",
    DRIVE_MAP_UNIT: data.DRIVE_MAP_UNIT ? (data.DRIVE_MAP_UNIT === "km" ? "km" : "mi") : fahrenheit ? "mi" : "km",
    PRESSURE_UNIT: data.PRESSURE_UNIT ? (data.PRESSURE_UNIT === "bar" ? "bar" : "psi") : fahrenheit ? "psi" : "bar",
    SYSTEM_TEMPERATURE_UNIT: data.SYSTEM_TEMPERATURE_UNIT ? (data.SYSTEM_TEMPERATURE_UNIT === "F" ? "F" : "C") : fahrenheit ? "F" : "C",
  }
}

/**
 * The keys to save for one unit change: the change, plus every unset unit
 * at what it shows now, so changing one never changes another.
 */
export function unitUpdates(data: SetupFormData, key: UnitKey, value: string): SetupFormData {
  const shown = resolvedUnits(data)
  const updates: SetupFormData = {}
  for (const other of Object.keys(shown) as UnitKey[]) {
    if (other !== key && !data[other]) updates[other] = shown[other]
  }
  updates[key] = value
  return updates
}
