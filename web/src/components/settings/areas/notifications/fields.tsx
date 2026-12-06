import { useState, type KeyboardEvent } from "react"
import { rowInputClass } from "@/components/settings/rows/rowInputClass"
import { SecretInput } from "@/components/setup/SecretInput"
import { cn } from "@/lib/utils"


/** Enter leaves the field, which saves it. */
function blurOnEnter(event: KeyboardEvent<HTMLElement>) {
  const target = event.target as HTMLElement
  if (event.key === "Enter" && target.tagName === "INPUT") target.blur()
}

/**
 * A text field for a live setting: typing changes only the field, and the
 * value is saved when the field is left (or Enter is pressed).
 */
export function CommitInput({ value, onCommit, label, placeholder, disabled, className }: {
  value: string
  onCommit: (next: string) => void
  label: string
  placeholder?: string
  disabled?: boolean
  className?: string
}) {
  const [typed, setTyped] = useState<string | null>(null)
  return (
    <input type="text" aria-label={label} value={typed ?? value} placeholder={placeholder} disabled={disabled} autoComplete="off"
      onChange={(event) => setTyped(event.target.value)}
      onKeyDown={blurOnEnter}
      onBlur={() => {
        if (typed !== null && typed !== value) onCommit(typed)
        setTyped(null)
      }}
      className={rowInputClass({ width: "full", className })} />
  )
}

/** A labelled field inside a service's panel. */
export function ServiceInput({ id, label, value, placeholder, secret, bad, disabled, onChange }: {
  id: string
  label: string
  value: string
  placeholder: string
  secret?: boolean
  bad?: boolean
  disabled?: boolean
  onChange: (next: string) => void
}) {
  const className = rowInputClass({ bad, width: "full" })
  return (
    <div onKeyDown={blurOnEnter}>
      <label htmlFor={id} className="mb-1 block text-[11px] font-medium text-slate-400">{label}</label>
      {secret ? (
        <SecretInput id={id} readOnly={disabled} value={value} onChange={onChange} placeholder={placeholder} className={cn(className, "pr-8")} />
      ) : (
        <input id={id} type="text" readOnly={disabled} value={value} onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder} autoComplete="off" className={className} />
      )}
    </div>
  )
}
