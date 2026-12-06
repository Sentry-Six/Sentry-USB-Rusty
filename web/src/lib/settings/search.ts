import { AREA_NAMES, type AreaId } from "./areas"

/**
 * One searchable row of an area. Each area lists its rows in a small data
 * file (`pages/settings/areas/<id>.rows.ts`) that the page loads up front;
 * the area itself, with its controls, is only loaded when it is opened or
 * has a match.
 */
export interface SearchRow {
  /** Unique within the area: the `id` its `<SettingRow>` carries. */
  id: string
  label: string
  hint?: string
  /** The title of the group the row sits in. */
  group?: string
  /** Other words to find it by, never shown. */
  keywords?: string
}

export interface AreaRows {
  area: AreaId
  rows: SearchRow[]
}

export interface AreaMatches {
  area: AreaId
  /** The matching rows' ids, in the area's order. */
  ids: string[]
}

/** The query as it is matched: trimmed, case ignored. */
export function normalizeQuery(query: string): string {
  return query.trim().toLowerCase()
}

/**
 * The rows a query finds, by area, in the page's order: it is looked for in
 * the row's label and hint, its group and its area's name.
 */
export function searchRows(areas: AreaRows[], query: string): AreaMatches[] {
  const needle = normalizeQuery(query)
  if (!needle) return []
  const matches: AreaMatches[] = []
  for (const { area, rows } of areas) {
    const ids = rows
      .filter((row) => [row.label, row.hint, row.group, AREA_NAMES[area], row.keywords]
        .filter(Boolean).join(" ").toLowerCase().includes(needle))
      .map((row) => row.id)
    if (ids.length) matches.push({ area, ids })
  }
  return matches
}

/** `text` cut around the first place the query appears, to mark it. */
export function highlightParts(text: string, query: string): { text: string; match: boolean }[] {
  const needle = normalizeQuery(query)
  const at = needle ? text.toLowerCase().indexOf(needle) : -1
  if (at < 0) return [{ text, match: false }]
  return [
    { text: text.slice(0, at), match: false },
    { text: text.slice(at, at + needle.length), match: true },
    { text: text.slice(at + needle.length), match: false },
  ].filter((part) => part.text !== "")
}
