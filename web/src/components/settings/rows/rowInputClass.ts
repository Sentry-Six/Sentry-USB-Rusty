import { cn } from "@/lib/utils"

// The look of a row's text box, shared by every area.

const INPUT = "max-w-full rounded-[9px] border bg-white/[0.04] px-2.5 py-1.5 text-xs text-slate-100 placeholder-slate-600 outline-none transition-colors disabled:opacity-50"
const INPUT_OK = "border-white/10 focus:border-blue-500/50"
const INPUT_BAD = "border-red-400/60 focus:border-red-400/60"
const WIDTHS = { default: "w-[190px]", small: "w-[84px] text-right", full: "w-full" }

/** The classes of a row's text box: red while its value is invalid. */
export function rowInputClass({ bad = false, width = "default", className }: {
  bad?: boolean
  /** `small` is the narrow, right-aligned box for numbers; `full` fills its container. */
  width?: keyof typeof WIDTHS
  className?: string
} = {}): string {
  return cn(INPUT, WIDTHS[width], bad ? INPUT_BAD : INPUT_OK, className)
}
