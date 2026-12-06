import type { InputHTMLAttributes, ReactNode } from "react"
import { cn } from "@/lib/utils"
import { rowInputClass } from "./rowInputClass"

// The text box and segmented choice every area draws in its rows, so they
// all look the same.

/** A text box for a row's control slot, with an optional unit after it. */
export function RowInput({ small, suffix, bad, className, ...props }: InputHTMLAttributes<HTMLInputElement> & {
  /** The narrow, right-aligned size for numbers. */
  small?: boolean
  suffix?: string
  bad?: boolean
}) {
  return (
    <>
      <input type="text" autoComplete="off" {...props}
        className={rowInputClass({ bad, width: small ? "small" : "default", className })} />
      {suffix && <span className="text-xs text-slate-500">{suffix}</span>}
    </>
  )
}

/** Segmented buttons for a short choice. */
export function RowSegmented<T extends string>({ label, options, value, onChange, disabled }: {
  /** Read to screen readers. */
  label?: string
  options: { value: T; label: ReactNode }[]
  value: string
  onChange: (next: T) => void
  disabled?: boolean
}) {
  return (
    <div role="group" aria-label={label} className="inline-flex max-w-full flex-wrap gap-0.5 rounded-[9px] bg-white/5 p-[3px]">
      {options.map((option) => {
        const on = option.value === value
        return (
          <button key={option.value} type="button" aria-pressed={on} disabled={disabled} onClick={() => onChange(option.value)}
            className={cn(
              "rounded-[7px] px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50",
              on ? "bg-white/10 text-slate-100 shadow-[0_0_0_1px_#1e242f]" : "text-slate-500 hover:text-slate-300",
            )}>
            {option.label}
          </button>
        )
      })}
    </div>
  )
}
