import { useSyncExternalStore, type ChangeEvent, type KeyboardEvent } from "react"
import { HOLIDAY_THEME_EVENT, THEME_PREFS } from "@/lib/holiday"
import { preferencesChanged, readAllPreferences } from "@/lib/preferences"
import { detectDestructiveChanges, destructiveKeys, type DestructiveChange } from "@/lib/setup/destructive"
import { requiredByProvider } from "@/lib/setup/notificationFields"
import { SIZE_FIELDS, THRESHOLD_FIELDS, thresholdForFile } from "@/lib/setup/requestBody"
import type { SetupFormData } from "@/lib/setup/types"
import { configErrors } from "@/lib/setup/validation"
import { UNIT_KEYS, refreshUnits } from "@/lib/units"
import type { AreaId } from "./areas"
import { SETTINGS_META, TEMPERATURE_KEYS, displayValue, settingMeta, thresholdMilli } from "./meta"

// Settings' copy of the Pi's configuration: what is saved there (`original`),
// what the user has staged on top of it (`draft`), and the preference store.
// Live settings are saved the moment they change; restart settings wait in
// the draft until the user applies them with a setup run.
//
// The store lives outside React, so staged changes survive moving between
// areas and leaving Settings for another page.

/** A preference's stored value: whatever JSON the store holds for it. */
export type PrefValue = string | number | boolean | null | undefined

export interface ConfigDraftState {
  /** "ready" once the config and preferences have been read. */
  status: "idle" | "loading" | "ready" | "error"
  loadError: string | null
  /** The active sentryusb.conf settings, as the file holds them. */
  original: SetupFormData
  /** `original` with the staged changes on top. */
  draft: SetupFormData
  /** The preference store. */
  prefs: Record<string, PrefValue>
  /** Why the last live save failed, until dismissed or the next save works. */
  error: string | null
}

export interface PendingChange {
  key: string
  label: string
  area: AreaId
  /** As shown: secrets are dots, an unset value is "empty". */
  from: string
  to: string
  destructive: boolean
}

export interface DraftReview {
  pending: PendingChange[]
  /** The wizard's validation errors for the draft; none means it can be applied. */
  errors: string[]
  /** The changes that recreate a drive, as the "Data Will Be Deleted" dialog lists them. */
  destructive: DestructiveChange[]
}

/** What the review dialog shows, in its order of precedence. */
export type ReviewView =
  | { kind: "errors"; errors: string[] }
  | { kind: "space"; message: string; pending: PendingChange[] }
  | { kind: "destructive"; changes: DestructiveChange[]; others: number }
  | { kind: "changes"; pending: PendingChange[]; safe: boolean }

const EMPTY: ConfigDraftState = { status: "idle", loadError: null, original: {}, draft: {}, prefs: {}, error: null }

let state: ConfigDraftState = EMPTY
const listeners = new Set<() => void>()
// Saves and reloads run one at a time: a config save rewrites the whole
// file from what it has just read, so two at once would undo each other.
let queue: Promise<unknown> = Promise.resolve()
// A reload that is waiting its turn; a second request joins it.
let waitingLoad: Promise<boolean> | null = null

function set(patch: Partial<ConfigDraftState>) {
  state = { ...state, ...patch }
  for (const listener of listeners) listener()
}

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task)
  queue = run.catch(() => {})
  return run
}

// ── Pure logic ──

/** The active settings out of a `GET /api/setup/config` reply. */
export function activeConfig(reply: unknown): SetupFormData {
  const flat: SetupFormData = {}
  if (!reply || typeof reply !== "object") return flat
  for (const [key, entry] of Object.entries(reply)) {
    if (typeof entry === "string") flat[key] = entry
    else if (entry && typeof entry === "object" && (entry as { active?: unknown }).active === true) {
      flat[key] = String((entry as { value?: unknown }).value ?? "")
    }
  }
  return flat
}

function comparable(key: string, value: string | undefined): string {
  const text = value ?? ""
  // "68000" in the file and "68.0" staged are one temperature.
  if (TEMPERATURE_KEYS.has(key)) {
    const milli = thresholdMilli(text)
    if (milli !== null) return String(milli)
  }
  // A bare size is saved with a G; "128" and "128G" are one size.
  return SIZE_FIELDS.has(key) && /^\d+$/.test(text) ? text + "G" : text
}

function differs(key: string, a: string | undefined, b: string | undefined): boolean {
  return comparable(key, a) !== comparable(key, b)
}

/** What the draft changes, in the metadata table's order, then anything it does not list. */
export function pendingChanges(original: SetupFormData, draft: SetupFormData): PendingChange[] {
  const keys = [...new Set([...Object.keys(SETTINGS_META), ...Object.keys(original), ...Object.keys(draft)])]
  const changes: PendingChange[] = []
  for (const key of keys) {
    const meta = settingMeta(key)
    if (meta.quiet || meta.pref) continue
    let from: string | undefined
    let to: string | undefined
    if (meta.derive) {
      from = meta.derive(original)
      to = meta.derive(draft)
    } else if (key.startsWith("_")) {
      continue
    } else {
      from = original[key]
      to = draft[key]
    }
    if (!differs(key, from, to)) continue
    changes.push({
      key, label: meta.label, area: meta.area, destructive: !!meta.destructive,
      from: displayValue(key, from), to: displayValue(key, to),
    })
  }
  return changes
}

/** The staged changes: every draft key that differs from `original`. A cleared key is "". */
export function stagedChanges(original: SetupFormData, draft: SetupFormData): SetupFormData {
  const changes: SetupFormData = {}
  for (const key of new Set([...Object.keys(original), ...Object.keys(draft)])) {
    if ((draft[key] ?? "") !== (original[key] ?? "")) changes[key] = draft[key] ?? ""
  }
  return changes
}

/**
 * The draft moved onto what the Pi holds now: its settings, with the staged
 * changes on top. Other parts of the app save settings too, and a setup run
 * sends the whole draft back, so the draft must never carry an old copy of
 * a setting the user did not stage.
 */
export function rebaseDraft(config: SetupFormData, original: SetupFormData, draft: SetupFormData): SetupFormData {
  return { ...config, ...stagedChanges(original, draft) }
}

/**
 * The body for a live save: the Pi comments out every active key a save
 * leaves out, so it is the file's active settings with the change on top.
 * An empty value turns the key off. A provider is on when any of its
 * required fields is filled in.
 */
export function liveSaveBody(active: SetupFormData, updates: SetupFormData): SetupFormData {
  const body = { ...active, ...updates }
  for (const [enableKey, fields] of Object.entries(requiredByProvider)) {
    if (fields.some((field) => field in updates)) {
      body[enableKey] = fields.some((field) => (body[field] ?? "").trim() !== "") ? "true" : "false"
    }
  }
  for (const key of Object.keys(body)) if (body[key] === "" || key.startsWith("_")) delete body[key]
  // The file holds a threshold in thousandths of a degree, which the Pi reads as it is.
  for (const key of THRESHOLD_FIELDS) if (body[key]) body[key] = thresholdForFile(body[key])
  return body
}

/**
 * The settings as the Pi reads them: with no archive system set, there is
 * no archive (the wizard's own checks assume SMB, its first-run default).
 */
function asThePiReads(data: SetupFormData): SetupFormData {
  return { ARCHIVE_SYSTEM: "none", ...data }
}

/**
 * The changes that recreate a drive. The wizard's check, plus a newly
 * chosen data drive: setup formats it, which the wizard's check only
 * lists when one drive replaces another.
 */
function destructiveChanges(original: SetupFormData, draft: SetupFormData): DestructiveChange[] {
  const changes = detectDestructiveChanges(draft, original)
  const drive = (draft.DATA_DRIVE ?? "").trim()
  if (drive && drive !== (original.DATA_DRIVE ?? "").trim() && !changes.some((change) => change.key === "DATA_DRIVE")) {
    changes.unshift({
      key: "DATA_DRIVE",
      label: `External data drive: ${drive}`,
      reason: "WARNING: The selected drive will be wiped.",
    })
  }
  return changes
}

/** Everything the review dialog needs to decide what to show. */
export function reviewDraft(original: SetupFormData, draft: SetupFormData): DraftReview {
  return {
    pending: pendingChanges(original, draft),
    errors: configErrors(asThePiReads(draft)),
    destructive: destructiveChanges(original, draft),
  }
}

/**
 * Which screen the review dialog shows: validation errors first, then the
 * Pi's free-space rejection, then the data-loss confirmation, else the
 * plain list of changes. `safe` is false when a change touches a drive
 * without being listed as recreating one, so "Your data is safe" is only
 * said when nothing drive-related is staged.
 */
export function reviewView(review: DraftReview, spaceRejection: string | null): ReviewView {
  if (review.errors.length) return { kind: "errors", errors: review.errors }
  if (spaceRejection) return { kind: "space", message: spaceRejection, pending: review.pending }
  if (review.destructive.length) {
    const listed = new Set(destructiveKeys(review.destructive))
    return {
      kind: "destructive",
      changes: review.destructive,
      others: review.pending.filter((change) => !listed.has(change.key)).length,
    }
  }
  return { kind: "changes", pending: review.pending, safe: review.pending.every((change) => !change.destructive) }
}

/**
 * "Skip Data-Affecting Changes": the draft with every listed change put
 * back to what the Pi holds, so what is left recreates no drive.
 */
export function withoutDestructive(original: SetupFormData, draft: SetupFormData): SetupFormData {
  const safe = { ...draft }
  for (const key of destructiveKeys(destructiveChanges(original, draft))) {
    if (key in original) safe[key] = original[key]
    else delete safe[key]
  }
  return safe
}

/** A draft as the file will hold it once applied: no cleared keys, no editing-only ones. */
function asSaved(draft: SetupFormData): SetupFormData {
  return Object.fromEntries(Object.entries(draft).filter(([key, value]) => value !== "" && !key.startsWith("_")))
}

// ── Reading and saving ──

async function readConfig(): Promise<SetupFormData> {
  // Never from the browser cache: the Pi lets this reply be reused for
  // 30 s, and a save sends back everything it read.
  const response = await fetch("/api/setup/config", { cache: "no-store" })
  if (!response.ok) throw new Error("config read failed")
  return activeConfig(await response.json())
}

async function readPrefs(): Promise<Record<string, PrefValue>> {
  return await readAllPreferences() as Record<string, PrefValue>
}

/**
 * Reads the config and preferences from the Pi. Staged changes are kept on
 * top of whatever the Pi now holds. Resolves to whether the read worked;
 * a failed re-read leaves the last good copy in place.
 */
function load(): Promise<boolean> {
  if (waitingLoad) return waitingLoad
  if (state.status === "idle" || state.status === "error") set({ status: "loading", loadError: null })
  const run = enqueue(async () => {
    if (waitingLoad === run) waitingLoad = null
    try {
      const [config, prefs] = await Promise.all([readConfig(), readPrefs()])
      set({ status: "ready", loadError: null, original: config, draft: rebaseDraft(config, state.original, state.draft), prefs })
      return true
    } catch {
      if (state.status !== "ready") set({ status: "error", loadError: "Couldn't load settings." })
      return false
    }
  })
  waitingLoad = run
  return run
}

function saveFailed(keys: string[]): string {
  const names = keys.map((key) => settingMeta(key).label)
  return `Couldn't save ${names.length === 1 ? names[0] : "your changes"}. Try again.`
}

function restore(target: SetupFormData, key: string, value: string | undefined) {
  if (value === undefined) delete target[key]
  else target[key] = value
}

/**
 * Saves sentryusb.conf settings now. Each save reads the file's active
 * settings and sends them all back with the change (see `liveSaveBody`).
 * The new values show at once and are put back, with an error, if the save
 * fails.
 */
function saveConfig(updates: SetupFormData): Promise<boolean> {
  const keys = Object.keys(updates)
  const before = Object.fromEntries(keys.map((key) => [key, { original: state.original[key], draft: state.draft[key] }]))
  set({ original: { ...state.original, ...updates }, draft: { ...state.draft, ...updates }, error: null })
  return enqueue(async () => {
    try {
      const response = await fetch("/api/setup/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(liveSaveBody(await readConfig(), updates)),
      })
      if (!response.ok) throw new Error("config save failed")
      // A reload that was already under way read the file before this save.
      const stale = keys.filter((key) => state.original[key] !== updates[key])
      if (stale.length) {
        const original = { ...state.original }
        const draft = { ...state.draft }
        for (const key of stale) {
          if ((draft[key] ?? "") === (original[key] ?? "")) draft[key] = updates[key]
          original[key] = updates[key]
        }
        set({ original, draft })
      }
      // The rest of the app reads units from their own store.
      if (keys.some((key) => UNIT_KEYS.includes(key))) refreshUnits()
      return true
    } catch {
      // Put back only what this save changed; later edits stand.
      const original = { ...state.original }
      const draft = { ...state.draft }
      for (const key of keys) {
        if (state.original[key] !== updates[key]) continue
        restore(original, key, before[key].original)
        if (state.draft[key] === updates[key]) restore(draft, key, before[key].draft)
      }
      set({ original, draft, error: saveFailed(keys) })
      return false
    }
  })
}

/** Saves one preference now, shown at once and put back if the save fails. */
function savePref(key: string, value: PrefValue): Promise<boolean> {
  const had = key in state.prefs
  const before = state.prefs[key]
  set({ prefs: { ...state.prefs, [key]: value }, error: null })
  return enqueue(async () => {
    try {
      const response = await fetch("/api/config/preference", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key, value }),
      })
      if (!response.ok) throw new Error("preference save failed")
      preferencesChanged()
      // The sidebar shows or hides Community from these two.
      if (key.startsWith("community_")) window.dispatchEvent(new CustomEvent("community-prefs-changed"))
      if (Object.values(THEME_PREFS).includes(key)) window.dispatchEvent(new CustomEvent(HOLIDAY_THEME_EVENT))
      return true
    } catch {
      if (state.prefs[key] === value) {
        const prefs = { ...state.prefs }
        if (had) prefs[key] = before
        else delete prefs[key]
        set({ prefs, error: saveFailed([key]) })
      } else {
        set({ error: saveFailed([key]) })
      }
      return false
    }
  })
}

/**
 * Saves a live setting at once: a preference to the preference store,
 * anything else to sentryusb.conf. Resolves to whether it saved.
 */
function setLive(key: string, value: PrefValue): Promise<boolean> {
  if (settingMeta(key).pref) return savePref(key, value)
  return saveConfig({ [key]: String(value ?? "") })
}

/** Saves several sentryusb.conf settings in one write. */
function setLiveMany(updates: SetupFormData): Promise<boolean> {
  return saveConfig(updates)
}

/** Changes the draft only; nothing is sent until the changes are applied. */
function stage(key: string, value: string) {
  set({ draft: { ...state.draft, [key]: value } })
}

/** Stages several settings at once (a choice that sets more than one key). */
function stageMany(updates: SetupFormData) {
  set({ draft: { ...state.draft, ...updates } })
}

/** Saves or stages by the setting's kind in the metadata table. */
function change(key: string, value: string): void {
  // A preference is kept apart from sentryusb.conf and saves at once.
  // Everything else waits in the draft until the bar's Save or Apply.
  if (settingMeta(key).pref) void savePref(key, value)
  else stage(key, value)
}

/**
 * Whether applying the draft needs the setup run and a restart: true when
 * any staged setting is not one the Pi takes at once.
 */
export function draftNeedsRestart(original: SetupFormData, draft: SetupFormData): boolean {
  return Object.keys(stagedChanges(original, draft)).some((key) => settingMeta(key).kind !== "live")
}

/** Saves the draft now. Only for a draft that needs no restart. */
function saveStaged(): Promise<boolean> {
  const staged = stagedChanges(state.original, state.draft)
  if (!Object.keys(staged).length) return Promise.resolve(true)
  return saveConfig(staged)
}

/** Drops every staged change. */
function discard() {
  set({ draft: { ...state.original } })
}

/** "Skip Data-Affecting Changes": un-stages whatever would recreate a drive. */
function skipDestructive() {
  set({ draft: withoutDestructive(state.original, state.draft) })
}

function pending(): PendingChange[] {
  return pendingChanges(state.original, state.draft)
}

function review(): DraftReview {
  return reviewDraft(state.original, state.draft)
}

function clearError() {
  if (state.error) set({ error: null })
}

/**
 * The Pi now holds the draft (a setup run has saved it), so nothing is
 * staged any more. Read it back with `load()` once the Pi has restarted.
 */
function markApplied() {
  const saved = asSaved(state.draft)
  set({ original: saved, draft: { ...saved } })
}

function subscribe(listener: () => void): () => void {
  const wasEmpty = listeners.size === 0
  listeners.add(listener)
  // Read again whenever Settings is opened, so edits made elsewhere show.
  if (wasEmpty) void load()
  return () => { listeners.delete(listener) }
}

function snapshot(): ConfigDraftState {
  return state
}

/** The store, for code outside React. Components use the hooks below. */
export const configDraft = {
  getState: snapshot, subscribe, load, setLive, setLiveMany, stage, stageMany, change,
  pending, review, saveStaged, discard, skipDestructive, markApplied, clearError,
}

/** Settings' configuration: the saved values, the draft, and how to change them. */
export function useConfigDraft() {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot)
  return {
    ...current,
    load, setLive, setLiveMany, stage, stageMany, change, saveStaged, discard, skipDestructive, markApplied, clearError,
    /** The staged changes, for the pending bar and the review dialog. */
    pending: () => pendingChanges(current.original, current.draft),
    review: () => reviewDraft(current.original, current.draft),
  }
}

/**
 * One sentryusb.conf setting, for a row's control: its current value (the
 * draft, so a staged change shows), whether it is staged, and `set`, which
 * saves or stages by the setting's kind.
 */
export function useSetting(key: string) {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot)
  const meta = settingMeta(key)
  const value = meta.derive ? meta.derive(current.draft) : current.draft[key] ?? ""
  const saved = meta.derive ? meta.derive(current.original) : current.original[key] ?? ""
  return {
    meta,
    value,
    /** The value on the Pi. */
    saved,
    /** Staged and waiting to be applied. */
    staged: differs(key, saved, value),
    ready: current.status === "ready",
    set: (next: string) => change(key, next),
  }
}

/**
 * A setting that is typed. A staged one follows each keystroke. One that
 * saves at once waits until the box is left or Enter is pressed, so the Pi
 * never acts on a half-typed value.
 */
export function useTypedSetting(key: string) {
  const setting = useSetting(key)
  return {
    ...setting,
    inputProps: {
      onChange: (event: ChangeEvent<HTMLInputElement>) => setting.set(event.target.value),
      onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => { if (event.key === "Enter") event.currentTarget.blur() },
    },
  }
}

/** One preference: its stored value and a setter that saves at once. */
export function usePref(key: string) {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot)
  return {
    value: current.prefs[key],
    ready: current.status === "ready",
    set: (next: PrefValue) => savePref(key, next),
  }
}

/** Test seam: back to an unloaded store. */
export function resetConfigDraftForTests() {
  state = EMPTY
  queue = Promise.resolve()
  waitingLoad = null
  listeners.clear()
  preferencesChanged()
}
