import { createContext, useContext } from "react"
import type { AreaId } from "@/lib/settings/areas"

/** Where an area's rows are being drawn: the area itself, or search results. */
export interface AreaScope {
  area: AreaId | null
  /**
   * Set in search results: the query, and the ids of this area's rows that
   * match it. Only those rows are drawn. `null` when the area is shown whole.
   */
  filter: { query: string; ids: ReadonlySet<string> } | null
  /** The area heading's slot for `<AreaActions>`; none in search results. */
  actionsSlot: HTMLElement | null
  /** A drawn row counts itself as a search result; the return value takes it back. */
  countRow?: () => () => void
}

export const AreaScopeContext = createContext<AreaScope>({ area: null, filter: null, actionsSlot: null })

export function useAreaScope(): AreaScope {
  return useContext(AreaScopeContext)
}

/** A group counts the rows drawn inside it; the return value takes one back. */
export const GroupContext = createContext<(() => () => void) | null>(null)

/** The DOM id of the row or block with this search id, which `?row=` links to. */
export function rowDomId(id: string): string {
  return `setting-row-${id}`
}
