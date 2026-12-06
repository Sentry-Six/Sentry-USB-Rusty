import { useState, type InputHTMLAttributes, type ReactNode } from "react"
import { RowInput } from "@/components/settings/rows/RowControls"

// Small controls the System and Updates areas draw inside their rows.

/**
 * A text box that saves when it is left or Enter is pressed, for a setting
 * that is saved at once: saving every keystroke would write the file each time.
 */
export function CommitInput({ value, onCommit, ...props }: Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange"> & {
  value: string
  onCommit: (next: string) => void
  small?: boolean
  suffix?: string
}) {
  const [text, setText] = useState<string | null>(null)
  const commit = () => {
    if (text !== null && text !== value) onCommit(text.trim())
    setText(null)
  }
  return (
    <RowInput {...props} value={text ?? value}
      onChange={(event) => setText(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => { if (event.key === "Enter") commit() }} />
  )
}

/** The small labelled facts grid ("Board", "Uptime", …). */
export function Facts({ items }: { items: [string, ReactNode][] }) {
  return (
    <div className="grid w-full grid-cols-[repeat(auto-fit,minmax(118px,1fr))] gap-2">
      {items.map(([label, value]) => (
        <div key={label} className="min-w-0 rounded-[9px] border border-white/[0.06] bg-white/[0.03] px-2.5 py-2">
          <small className="block text-[10.5px] uppercase tracking-[0.06em] text-slate-500">{label}</small>
          <b className="block truncate text-[13px] font-semibold text-slate-200">{value}</b>
        </div>
      ))}
    </div>
  )
}

/** One entry of a list inside a row (a backup, a connection). */
export function SubItem({ title, detail, children }: { title: ReactNode; detail?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex items-center gap-2.5 rounded-[9px] border border-white/[0.06] bg-white/[0.03] px-2.5 py-2">
      <div className="min-w-0 flex-1">
        <b className="block text-xs font-medium text-slate-200">{title}</b>
        {detail && <small className="block text-[11px] text-slate-500">{detail}</small>}
      </div>
      {children}
    </div>
  )
}

/** A link styled like a row button, opening in a new tab. */
export function LinkButton({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer"
      className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:bg-white/10">
      {children}
    </a>
  )
}
