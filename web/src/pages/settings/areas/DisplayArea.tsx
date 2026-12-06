import { useState } from "react"
import { AdvancedGroup, RowButton, RowSwitch, SettingRow, SettingsGroup } from "@/components/settings/rows/SettingsRows"
import { TireBandsEditor } from "@/components/settings/sections/TireBandsEditor"
import { TIME_ZONES } from "@/components/settings/areas/display/timeZones"
import { resolvedUnits, unitUpdates, type UnitKey } from "@/components/settings/areas/display/units"
import { RowSegmented } from "@/components/settings/rows/RowControls"
import { SelectMenu } from "@/components/ui/SelectMenu"
import { HOLIDAY_THEME_PREF, holidayClock, holidayPrefOn, inHolidayWindow } from "@/lib/holiday"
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
      {inHolidayWindow(holidayClock.now()) && (
        <SettingsGroup title="Appearance">
          <HolidayThemeRow />
        </SettingsGroup>
      )}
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
          void store.setLiveMany({ ...SYSTEMS[next as keyof typeof SYSTEMS], SYSTEM_TEMPERATURE_UNIT: shown.SYSTEM_TEMPERATURE_UNIT })
        }} />
    </SettingRow>
  )
}

/**
 * A unit switch. Saved through Settings' store, which then has lib/units.ts
 * read the units again, so the rest of the app follows.
 */
function UnitRow({ unit: unitKey, label, options }: (typeof UNIT_ROWS)[number]) {
  const store = useConfigDraft()
  const ready = store.status === "ready"
  const shown = resolvedUnits(store.draft)[unitKey]
  return (
    <SettingRow settingKey={unitKey} label={label}>
      <RowSegmented label={label} options={options} value={shown} disabled={!ready}
        onChange={(next) => { if (next !== shown) void store.setLiveMany(unitUpdates(store.draft, unitKey, next)) }} />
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

/** Shown only from December 1 to January 1, when the theme can show. */
function HolidayThemeRow() {
  const pref = usePref(HOLIDAY_THEME_PREF)
  return (
    <SettingRow settingKey={HOLIDAY_THEME_PREF} label="Holiday theme">
      <RowSwitch label="Holiday theme" checked={holidayPrefOn(pref.value)} disabled={!pref.ready}
        onChange={(next) => void pref.set(next ? "enabled" : "disabled")} />
    </SettingRow>
  )
}
