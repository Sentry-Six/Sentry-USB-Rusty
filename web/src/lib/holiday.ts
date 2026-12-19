import { useEffect, useSyncExternalStore } from "react"
import { readPreference } from "@/lib/preferences"

/** The preference behind Settings > Display & Units > Christmas theme (named
 * for its old single switch, so an owner who turned that off keeps Christmas off). */
export const HOLIDAY_THEME_PREF = "holiday_theme"
/** The preference behind Settings > Display & Units > New Year theme. */
export const NEW_YEAR_THEME_PREF = "new_year_theme"
/** Sent by the preference store once a change to either switch is saved. */
export const HOLIDAY_THEME_EVENT = "holiday-theme-changed"

export type HolidaySeason = "christmas" | "new_year"

/** Each theme's switch. */
export const THEME_PREFS: Record<HolidaySeason, string> = {
  christmas: HOLIDAY_THEME_PREF,
  new_year: NEW_YEAR_THEME_PREF,
}

/** Test seam: the browser's local date. */
export const holidayClock = { now: () => new Date() }

/**
 * The theme the date calls for while its switch has no value: Christmas from
 * December 1 to 25, New Year on January 1 and 2. The Pi sets the switches
 * with the seasons (once its clock is checked), so a switch with a value is
 * followed at any time of year.
 */
export function holidaySeason(date: Date): HolidaySeason | null {
  if (date.getMonth() === 11 && date.getDate() <= 25) return "christmas"
  if (date.getMonth() === 0 && date.getDate() <= 2) return "new_year"
  return null
}

/** The year a New Year theme celebrates: this one in January to June, the next after. */
export function newYear(date: Date): number {
  return date.getMonth() < 6 ? date.getFullYear() : date.getFullYear() + 1
}

/** A switch's value: true or false once set, null while no choice has been made. */
export function switchState(value: unknown): boolean | null {
  if (value === undefined || value === null) return null
  return value !== "disabled" && value !== false && value !== "false"
}

/** Whether a theme's switch reads on: its value, or its season while it has none. */
export function themeOn(theme: HolidaySeason, value: unknown, date: Date): boolean {
  return switchState(value) ?? holidaySeason(date) === theme
}

/**
 * The theme to show. `?holiday=christmas` or `?holiday=new-year` in the
 * address shows one for that page. Otherwise the one the date calls for if
 * its switch is on, then any theme switched on.
 */
export function showingTheme(values: Record<HolidaySeason, unknown>, date: Date, preview: string | null): HolidaySeason | null {
  if (preview === "christmas") return "christmas"
  if (preview === "new-year") return "new_year"
  const season = holidaySeason(date)
  if (season && themeOn(season, values[season], date)) return season
  if (themeOn("christmas", values.christmas, date)) return "christmas"
  if (themeOn("new_year", values.new_year, date)) return "new_year"
  return null
}

// One read of both switches, shared by every part of the themes.
let values: Record<HolidaySeason, unknown> = { christmas: null, new_year: null }
let started = false
const listeners = new Set<() => void>()

function notify() {
  for (const listener of listeners) listener()
}

async function readPrefs() {
  try {
    const next = {
      christmas: await readPreference(HOLIDAY_THEME_PREF),
      new_year: await readPreference(NEW_YEAR_THEME_PREF),
    }
    if (next.christmas === values.christmas && next.new_year === values.new_year) return
    values = next
    notify()
  } catch {
    /* keep what was read before */
  }
}

/** How often an open page looks again: the date rolls over, and the Pi
 * moves the switches at Christmas and New Year. */
const RECHECK_MS = 5 * 60 * 1000

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (!started) {
    started = true
    window.addEventListener(HOLIDAY_THEME_EVENT, () => { void readPrefs() })
    void readPrefs()
    window.setInterval(() => { notify(); void readPrefs() }, RECHECK_MS)
  }
  return () => { listeners.delete(listener) }
}

function preview(): string | null {
  return typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("holiday")
}

/** The theme showing now, if any; "" for none. */
function current(): HolidaySeason | "" {
  return showingTheme(values, holidayClock.now(), preview()) ?? ""
}
const none = () => "" as const

/** Which holiday theme is showing, if any. */
export function useHolidaySeason(): HolidaySeason | null {
  return useSyncExternalStore(subscribe, current, none) || null
}

/** Whether the Christmas theme is showing. */
export function useHolidayTheme(): boolean {
  return useHolidaySeason() === "christmas"
}

/**
 * Marks <html> while a theme shows, for the touches in index.css:
 * data-holiday for Christmas, data-new-year for New Year.
 */
export function useHolidayRootMark(season: HolidaySeason | null) {
  useEffect(() => {
    if (!season) return
    const root = document.documentElement
    const key = season === "christmas" ? "holiday" : "newYear"
    root.dataset[key] = ""
    return () => { delete root.dataset[key] }
  }, [season])
}
