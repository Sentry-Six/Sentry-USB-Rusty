import { rowInputClass } from "@/components/settings/rows/rowInputClass"

/** A text field in a row's control slot; red while its value is invalid. */
export function fieldClass(invalid = false, className?: string): string {
  return rowInputClass({ bad: invalid, className })
}
