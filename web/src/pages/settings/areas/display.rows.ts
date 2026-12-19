import type { SearchRow } from "@/lib/settings/search"

export const rows: SearchRow[] = [
  { id: "measurement-system", label: "Measurement system", group: "Units", keywords: "metric imperial units" },
  { id: "TEMPERATURE_UNIT", label: "Temperature", group: "Units", keywords: "celsius fahrenheit metric imperial units" },
  { id: "DRIVE_MAP_UNIT", label: "Distance", group: "Units", keywords: "km mi kilometres miles metric imperial units" },
  { id: "PRESSURE_UNIT", label: "Tire pressure", group: "Units", keywords: "psi bar tyre units" },
  { id: "TIRE_PSI_BANDS", label: "Tire pressure ranges", group: "Units", keywords: "psi bar tyre bands optimal unsafe cybertruck" },
  { id: "TIME_ZONE", label: "Time zone", group: "Region", keywords: "timezone clock detect automatically" },
  { id: "holiday_theme", label: "Christmas theme", group: "Appearance", keywords: "holiday christmas snow festive decorations season" },
  { id: "new_year_theme", label: "New Year theme", group: "Appearance", keywords: "holiday new year fireworks confetti celebration" },
  { id: "SYSTEM_TEMPERATURE_UNIT", label: "Pi temperatures", group: "Advanced", keywords: "system cpu celsius fahrenheit" },
]
