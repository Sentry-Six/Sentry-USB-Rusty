import { useState, type ReactNode } from "react"
import { Callout, RowError, RowSwitch, SettingRow } from "@/components/settings/rows/SettingsRows"
import { SecretInput } from "@/components/setup/SecretInput"
import { SelectMenu } from "@/components/ui/SelectMenu"
import { rowInputClass } from "@/components/settings/rows/rowInputClass"
import { useSetting, useTypedSetting } from "@/lib/settings/configDraft"
import { cn } from "@/lib/utils"

// The row controls Footage & Archive uses: a text field, an on/off switch,
// and a drive size, each bound to one setting.

export function Suffix({ children }: { children: ReactNode }) {
  return <span className="text-xs text-slate-500">{children}</span>
}

interface InputRowProps {
  id?: string
  settingKey: string
  label: string
  hint?: string
  placeholder?: string
  /** A short number field. */
  small?: boolean
  suffix?: string
  secret?: boolean
  /** The wizard's message for this field, shown under the row. */
  error?: string | null
}

/** A text setting, staged as it is typed or saved once the box is left, by the setting's kind. */
export function InputRow({ id, settingKey, label, hint, placeholder, small, suffix, secret, error }: InputRowProps) {
  const setting = useTypedSetting(settingKey)
  const className = rowInputClass({ bad: !!error, width: small ? "small" : "default" })
  return (
    <SettingRow id={id} settingKey={settingKey} label={label} hint={hint} below={error && <RowError>{error}</RowError>}>
      {secret ? (
        <SecretInput label={label} value={setting.value} onChange={setting.set} placeholder={placeholder}
          readOnly={!setting.ready} className={cn(className, "pr-8")} />
      ) : (
        <input type="text" aria-label={label} value={setting.value} placeholder={placeholder} disabled={!setting.ready}
          autoComplete="off" spellCheck={false} aria-invalid={error ? true : undefined}
          {...setting.inputProps} className={className} />
      )}
      {suffix && <Suffix>{suffix}</Suffix>}
    </SettingRow>
  )
}

const strictlyOn = (value: string) => value === "true"

interface SwitchRowProps {
  id?: string
  settingKey: string
  label: string
  hint?: string
  /** What an unset value means, as the wizard reads it. */
  fallback?: "true" | "false"
  isOn?: (value: string) => boolean
  onToggle?: () => void
}

/** An on/off setting, saved as "true" or "false". */
export function SwitchRow({ id, settingKey, label, hint, fallback = "false", isOn = strictlyOn, onToggle }: SwitchRowProps) {
  const setting = useSetting(settingKey)
  return (
    <SettingRow id={id} settingKey={settingKey} label={label} hint={hint}>
      <RowSwitch label={label} checked={isOn(setting.value || fallback)} disabled={!setting.ready}
        onChange={(next) => { setting.set(String(next)); onToggle?.() }} />
    </SettingRow>
  )
}

type Unit = "G" | "M"

interface SizeRowProps {
  settingKey: string
  label: string
  /** What an emptied field falls back to, as in the wizard. */
  defaultVal: string
  placeholder?: string
  /** Shown only for a size in GB, as in the wizard. */
  warning?: string
  error?: string | null
}

/**
 * A drive size, in GB or MB. It behaves as the wizard's SizeInput: the
 * number is committed with its unit when the field loses focus, and an
 * emptied field falls back to `defaultVal`.
 */
export function SizeRow({ settingKey, label, defaultVal, placeholder, warning, error }: SizeRowProps) {
  const setting = useSetting(settingKey)
  const raw = setting.value
  const numericVal = raw.replace(/[gGmM]/g, "")
  const [unit, setUnit] = useState<Unit>(() => (/[mM]$/.test(raw) ? "M" : "G"))
  const [localVal, setLocalVal] = useState(numericVal)
  const [focused, setFocused] = useState(false)
  const [observedRaw, setObservedRaw] = useState(raw)
  if (raw !== observedRaw) {
    setObservedRaw(raw)
    if (/[mM]$/.test(raw)) setUnit("M")
    else if (/[gG]$/.test(raw)) setUnit("G")
  }

  function commit() {
    setFocused(false)
    const cleaned = localVal.replace(/[^0-9]/g, "")
    const next = cleaned ? cleaned + unit : defaultVal
    if (next !== raw) setting.set(next)
  }

  function changeUnit(next: Unit) {
    setUnit(next)
    const current = focused ? localVal : numericVal
    if (current) setting.set(current + next)
  }

  const showWarning = !!warning && !!numericVal && unit === "G"
  return (
    <SettingRow settingKey={settingKey} label={label}
      below={(error || showWarning) && <div className="space-y-2">
        {error && <RowError>{error}</RowError>}
        {showWarning && <Callout tone="amber">{warning}</Callout>}
      </div>}>
      <input type="text" inputMode="numeric" aria-label={label} disabled={!setting.ready}
        value={focused ? localVal : numericVal} placeholder={placeholder ?? defaultVal}
        onFocus={() => { setFocused(true); setLocalVal(numericVal) }}
        onBlur={commit}
        onChange={(event) => setLocalVal(event.target.value.replace(/[^0-9]/g, ""))}
        className={rowInputClass({ bad: !!error, width: "small" })} />
      <SelectMenu label={`${label} units`} value={unit} disabled={!setting.ready} onChange={(value) => changeUnit(value as Unit)}
        options={[{ value: "G", label: "GB" }, { value: "M", label: "MB" }]} />
    </SettingRow>
  )
}

