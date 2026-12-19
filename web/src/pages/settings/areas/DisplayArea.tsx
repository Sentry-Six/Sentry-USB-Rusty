import { useState } from "react"
import { AdvancedGroup, RowButton, RowSwitch, SettingRow, SettingsGroup } from "@/components/settings/rows/SettingsRows"
import { TireBandsEditor } from "@/components/settings/sections/TireBandsEditor"
import { TIME_ZONES } from "@/components/settings/areas/display/timeZones"
import { resolvedUnits, unitUpdates, type UnitKey } from "@/components/settings/areas/display/units"
import { RowSegmented } from "@/components/settings/rows/RowControls"
import { SelectMenu } from "@/components/ui/SelectMenu"
import { THEME_PREFS, holidayClock, themeOn, type HolidaySeason } from "@/lib/holiday"
import { useConfigDraft, usePref, useSetting } from "@/lib/settings/configDraft"
import { useUnits } from "@/lib/units"

const PSI_TO_BAR = 0.0689476

const UNIT_ROWS: { unit: UnitKey; label: string; options: { value: string; label: string }[] }[] = [
  { unit: "TEMPERATURE_UNIT", label: "Temperature", options: [{ value: "C", label: "°C" }, { value: "F", label: "°F" }] },
  { unit: "DRIVE_MAP_UNIT", label: "Distance", options: [{ value: "km", label: "km" }, { value: "mi", label: "mi" }] },
  { unit: "PRESSURE_UNIT", label: "Tire pressure", options: [{ value: "psi", label: "psi" }, { value: "bar", label: "bar" }] },
]
const PI_TEMPERATURE = { unit: "SYSTEM_TEMPERATURE_UNIT" as const, label: "Pi temperatures", options: UNIT_ROWS[0].options }

export default function DisplayArea() {
  return (
    <>
      <SettingsGroup title="Units">
        <SystemRow />
        {UNIT_ROWS.map((row) => <UnitRow key={row.unit} {...row} />)}
        <TireRangesRow />
      </SettingsGroup>
      <SettingsGroup title="Region">
        <TimeZoneRow />
      </SettingsGroup>
      <SettingsGroup title="Appearance">
        <HolidayThemeRow theme="christmas" label="Christmas theme" />
        <HolidayThemeRow theme="new_year" label="New Year theme" />
      </SettingsGroup>
      <AdvancedGroup>
        <UnitRow {...PI_TEMPERATURE} />
      </AdvancedGroup>
    </>
  )
}

const SYSTEMS = {
  metric: { TEMPERATURE_UNIT: "C", DRIVE_MAP_UNIT: "km", PRESSURE_UNIT: "bar" },
  imperial: { TEMPERATURE_UNIT: "F", DRIVE_MAP_UNIT: "mi", PRESSURE_UNIT: "psi" },
} as const

/** Sets temperature, distance and tire pressure together. Neither side is lit while they are mixed. */
function SystemRow() {
  const store = useConfigDraft()
  const ready = store.status === "ready"
  const shown = resolvedUnits(store.draft)
  const matches = (system: keyof typeof SYSTEMS) =>
    (Object.keys(SYSTEMS[system]) as (keyof (typeof SYSTEMS)["metric"])[]).every((key) => shown[key] === SYSTEMS[system][key])
  const current = matches("metric") ? "metric" : matches("imperial") ? "imperial" : ""
  return (
    <SettingRow id="measurement-system" label="Measurement system">
      <RowSegmented label="Measurement system" value={current} disabled={!ready}
        options={[{ value: "metric", label: "Metric" }, { value: "imperial", label: "Imperial" }]}
        onChange={(next) => {
          if (next === current || !(next in SYSTEMS)) return
          // Keep the Pi's own temperature unit where it is.
          store.stageMany({ ...SYSTEMS[next as keyof typeof SYSTEMS], SYSTEM_TEMPERATURE_UNIT: shown.SYSTEM_TEMPERATURE_UNIT })
        }} />
    </SettingRow>
  )
}

/**
 * A unit switch. Staged in Settings' store; once saved, the store has
 * lib/units.ts read the units again, so the rest of the app follows.
 */
function UnitRow({ unit: unitKey, label, options }: (typeof UNIT_ROWS)[number]) {
  const store = useConfigDraft()
  const ready = store.status === "ready"
  const shown = resolvedUnits(store.draft)[unitKey]
  return (
    <SettingRow settingKey={unitKey} label={label}>
      <RowSegmented label={label} options={options} value={shown} disabled={!ready}
        onChange={(next) => { if (next !== shown) store.stageMany(unitUpdates(store.draft, unitKey, next)) }} />
    </SettingRow>
  )
}

function TireRangesRow() {
  const { tireBands, pressureBar } = useUnits()
  const [editing, setEditing] = useState(false)
  const unit = pressureBar ? "bar" : "psi"
  const shown = (psi: number) => (pressureBar ? (psi * PSI_TO_BAR).toFixed(2) : String(Math.round(psi * 10) / 10))
  return (
    <SettingRow settingKey="TIRE_PSI_BANDS" label="Tire pressure ranges" below={editing && <TireBandsEditor />}>
      <span className="text-xs tabular-nums text-slate-400">{shown(tireBands.optimalLow)}–{shown(tireBands.optimalHigh)} {unit}</span>
      <RowButton aria-expanded={editing} onClick={() => setEditing(!editing)}>{editing ? "Done" : "Edit"}</RowButton>
    </SettingRow>
  )
}

function TimeZoneRow() {
  const zone = useSetting("TIME_ZONE")
  const value = zone.value || "auto"
  // Unset already means "Detect automatically".
  const choose = (next: string) => zone.set(next === "auto" && !zone.saved ? "" : next)
  return (
    <SettingRow settingKey="TIME_ZONE" label="Time zone">
      <SelectMenu label="Time zone" searchable searchPlaceholder="Search time zones…" value={value} disabled={!zone.ready}
        onChange={choose}
        options={[
          ...(zone.value && !TIME_ZONES.includes(zone.value) ? [{ value: zone.value, label: `${zone.value} (configured)` }] : []),
          ...TIME_ZONES.map((name) => ({ value: name, label: name === "auto" ? "Detect automatically" : name })),
        ]} />
    </SettingRow>
  )
}

/**
 * A theme's switch. With no choice made it reads on in the theme's season;
 * the Pi moves it with the season, and the owner can turn it on any time.
 * Only one theme shows at a time, so turning one on turns the other off.
 */
function HolidayThemeRow({ theme, label }: { theme: HolidaySeason; label: string }) {
  const other: HolidaySeason = theme === "christmas" ? "new_year" : "christmas"
  const pref = usePref(THEME_PREFS[theme])
  const otherPref = usePref(THEME_PREFS[other])
  const now = holidayClock.now()
  return (
    <SettingRow settingKey={THEME_PREFS[theme]} label={label}>
      <RowSwitch label={label} checked={themeOn(theme, pref.value, now)} disabled={!pref.ready || !otherPref.ready}
        onChange={(next) => {
          void pref.set(next ? "enabled" : "disabled")
          if (next && themeOn(other, otherPref.value, now)) void otherPref.set("disabled")
        }} />
    </SettingRow>
  )
}
