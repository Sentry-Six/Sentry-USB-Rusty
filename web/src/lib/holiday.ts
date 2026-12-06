import { useEffect, useSyncExternalStore } from "react"

/** The preference behind Settings > Display & units > Holiday theme. */
export const HOLIDAY_THEME_PREF = "holiday_theme"
/** Sent by the preference store once a change to the preference is saved. */
export const HOLIDAY_THEME_EVENT = "holiday-theme-changed"

/** Test seam: the browser's local date. */
export const holidayClock = { now: () => new Date() }

/** December 1 to January 1, by the browser's local date. */
export function inHolidayWindow(date: Date): boolean {
  return date.getMonth() === 11 || (date.getMonth() === 0 && date.getDate() === 1)
}

/** On unless switched off. */
export function holidayPrefOn(value: unknown): boolean {
  return value !== "disabled" && value !== false && value !== "false"
}

// One read of the preference, shared by every part of the theme.
let prefOn = true
let started = false
const listeners = new Set<() => void>()

async function readPref() {
  try {
    const response = await fetch(`/api/config/preference?key=${HOLIDAY_THEME_PREF}`, { cache: "no-store" })
    if (!response.ok) return
    const data = await response.json() as { value?: unknown } | null
    const next = holidayPrefOn(data?.value)
    if (next === prefOn) return
    prefOn = next
    for (const listener of listeners) listener()
  } catch {
    /* keep the default */
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  if (!started) {
    started = true
    window.addEventListener(HOLIDAY_THEME_EVENT, () => { void readPref() })
    void readPref()
  }
  return () => { listeners.delete(listener) }
}

const getPref = () => prefOn
const noSubscribe = () => () => {}
const off = () => false

/**
 * Whether the holiday theme is showing: in the holiday window and not
 * switched off. Outside the window nothing is read from the Pi.
 */
export function useHolidayTheme(): boolean {
  const season = inHolidayWindow(holidayClock.now())
  const on = useSyncExternalStore(season ? subscribe : noSubscribe, season ? getPref : off, off)
  return season && on
}

/** Marks <html> while the theme shows, for the CSS touches in index.css. */
export function useHolidayRootMark(on: boolean) {
  useEffect(() => {
    if (!on) return
    const root = document.documentElement
    root.dataset.holiday = ""
    return () => { delete root.dataset.holiday }
  }, [on])
}
