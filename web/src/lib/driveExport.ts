import type { DriveExportStatus } from "./api.ts"

/** The Pi's drive-data export build as the Drives page shows it. */
export interface ExportProgress {
  routes: number
  total: number
  /** The route list is written; the rest of the file follows. */
  routesDone: boolean
}

/** A message on the "drive_export" hub channel. */
export interface ExportMessage {
  phase?: string
  boot?: number
  rev?: number
  /** Whether a build is running (on a refusal: the build that turned it away). */
  running?: boolean
  routes?: number
  total?: number
  routesDone?: boolean
  attempt?: string
  error?: string
}

export const REFUSED_NOTICE = "Another export is still being built or downloaded. Your download did not start."
export const CANCELLED_NOTICE = "The export was cancelled."
export const UNCONFIRMED_NOTICE = "The Pi did not confirm the export. If no file arrives, try again."
export const UNKNOWN_NOTICE = "The Pi restarted or lost track of the export. If no file arrived, try again."

/** How long a click shows its bar while the Pi has not confirmed it. */
export const CLICK_GRACE_MS = 8000
/** How long a finished build's full bar stays while the download starts. */
export const HOLD_COMPLETE_MS = 2000

/** This page's last Export click. `at` is a monotonic time (performance.now). */
export interface ExportClick {
  attempt: string
  at: number
  /** The Pi started a build for it. */
  confirmed: boolean
  /** The stamp of the news that confirmed it, to tell later replies from older ones. */
  confirmedBoot?: number
  confirmedRev?: number
  /** Its result is known: the build ended, the Pi turned it away, or lost it. */
  settled: boolean
  /** The grace period ran out with no word from the Pi. */
  expired: boolean
}

/**
 * Everything the export bar shows, in two independent parts.
 *
 * What the Pi is doing (`build`) comes from status replies and events stamped
 * with the Pi's boot id and a revision; anything older than what was applied
 * is dropped, whichever connection it came on. Only a status reply (read over
 * HTTP, one at a time) can move the page to another boot; an event from an
 * unknown boot asks for a fresh read instead.
 *
 * What happened to this page's click (`click`, `clickError`, `clickNotice`)
 * comes from facts the Pi reports about its attempt id: confirmed, ended,
 * turned away. Those are taken whatever their stamp, and once the click is
 * settled nothing changes them until the next click.
 */
export interface ExportState {
  boot?: number
  rev: number
  /** Status reads failed; the next status reply applies even at the same revision. */
  lost: boolean
  retired: number[]
  build: ExportProgress | null
  /** The attempt id of the build shown, when the Pi said. */
  buildAttempt?: string
  /** `build` is a finished build's full bar, shown briefly. */
  held: boolean
  click?: ExportClick
  clickError: string | null
  clickNotice: string | null
  /** The failure of another build this page was showing. */
  buildError: string | null
}

export const initialExportState: ExportState = {
  rev: -1,
  lost: false,
  retired: [],
  build: null,
  held: false,
  clickError: null,
  clickNotice: null,
  buildError: null,
}

export type ExportAction =
  | { type: "click"; attempt: string; now: number }
  | { type: "message"; message: ExportMessage }
  | { type: "status"; status: DriveExportStatus }
  /** Status reads keep failing: the Pi cannot say. */
  | { type: "statusLost" }
  | { type: "releaseHold"; boot?: number; rev: number }
  /** The download frame loaded an error body for this attempt; `refused` when the Pi turned it away. */
  | { type: "frameError"; attempt: string; error: string; refused: boolean }
  | { type: "tick"; attempt: string; now: number }

export interface ExportStep {
  state: ExportState
  /** Read the status again (an event from an unknown boot, or a refusal to reconcile). */
  refresh?: boolean
  /** Dispatch releaseHold for the current stamp after this many ms. */
  holdFor?: number
}

function failedText(error: string | undefined): string {
  return error ? `Export failed: ${error}` : "Export failed"
}

function progressOf(m: { routes?: number; total?: number; routesDone?: boolean }): ExportProgress {
  return { routes: Number(m.routes ?? 0), total: Number(m.total ?? 0), routesDone: Boolean(m.routesDone) }
}

/** Whether a stamped snapshot is newer than what the page applied; the state that records it. */
function stamped(
  s: ExportState,
  boot: number | undefined,
  rev: number | undefined,
  authoritative: boolean,
): { state?: ExportState; refresh?: boolean } {
  // An unstamped message comes from a Pi without revisions: take it.
  if (boot === undefined || rev === undefined) return { state: s }
  if (s.retired.includes(boot)) return {}
  if (boot !== s.boot) {
    if (!authoritative) return { refresh: true }
    const retired = s.boot === undefined ? s.retired : [...s.retired, s.boot].slice(-8)
    return { state: { ...s, boot, rev, retired, lost: false } }
  }
  // After lost status reads, the next reply rebuilds the view even at the
  // revision already seen; events still have to be newer.
  if (rev < s.rev || (rev === s.rev && !(authoritative && s.lost))) return {}
  return { state: { ...s, rev, lost: authoritative ? false : s.lost } }
}

function withClick(s: ExportState, change: Partial<ExportClick>): ExportState {
  return s.click ? { ...s, click: { ...s.click, ...change } } : s
}

function confirm(s: ExportState, boot: number | undefined, rev: number | undefined): ExportState {
  if (s.click?.confirmed) return s
  const next = withClick(s, { confirmed: true, confirmedBoot: boot, confirmedRev: rev })
  return next.clickNotice === UNCONFIRMED_NOTICE ? { ...next, clickNotice: null } : next
}

function settle(s: ExportState, error: string | null, notice: string | null): ExportState {
  return { ...withClick(s, { settled: true }), clickError: error, clickNotice: notice }
}

function settleWith(s: ExportState, phase: string, error?: string): ExportState {
  switch (phase) {
    case "refused":
      return settle(s, null, REFUSED_NOTICE)
    case "cancelled":
      return settle(s, null, CANCELLED_NOTICE)
    case "error":
      return settle(s, failedText(error), null)
    default:
      return settle(s, null, null)
  }
}

/** Whether a click is unanswered and in flight (it shows a starting bar). */
function clickOpen(s: ExportState): boolean {
  const c = s.click
  return c !== undefined && !c.settled && (c.confirmed || !c.expired)
}

/** One step of the export bar. Pure: the page keeps the state and runs the step's effects. */
export function reduceExport(state: ExportState, action: ExportAction): ExportStep {
  switch (action.type) {
    case "click":
      return {
        state: {
          ...state,
          click: { attempt: action.attempt, at: action.now, confirmed: false, settled: false, expired: false },
          clickError: null,
          clickNotice: null,
          buildError: null,
        },
      }

    case "message": {
      const m = action.message
      let s = state
      const click = s.click
      const own = click !== undefined && m.attempt === click.attempt
      if (own && !click.settled) {
        if (m.phase === "starting" || m.phase === "progress") s = confirm(s, m.boot, m.rev)
        else if (m.phase === "refused") {
          // A refusal of a reused id cannot undo a build the Pi confirmed.
          if (!click.confirmed) s = settleWith(s, "refused")
        } else if (m.phase === "complete" || m.phase === "cancelled" || m.phase === "error") {
          s = settleWith(s, m.phase, m.error)
        }
      }
      const refusedOwn = own && m.phase === "refused"
      const st = stamped(s, m.boot, m.rev, false)
      if (!st.state) return { state: s, refresh: st.refresh || refusedOwn }
      s = st.state
      const showing = s.build !== null && !s.held
      switch (m.phase) {
        case "starting":
        case "progress":
          return { state: { ...s, build: progressOf(m), buildAttempt: m.attempt, held: false, buildError: null } }
        case "refused":
          // Stamped like any change: it carries the build that turned it away.
          // The refusal names the refused click, not the running build, so the
          // build id stays as it was: the shown build's, or none (every end
          // of a shown build clears it).
          if (m.running) return { state: { ...s, build: progressOf(m), held: false, buildError: null }, refresh: refusedOwn }
          return { state: { ...s, build: null, buildAttempt: undefined, held: false }, refresh: refusedOwn }
        case "complete": {
          // The full bar briefly, while the browser's download takes over.
          const done = m.total !== undefined ? progressOf(m) : s.build
          if (done && done.total > 0) {
            return { state: { ...s, build: { routes: done.total, total: done.total, routesDone: true }, buildAttempt: undefined, held: true }, holdFor: HOLD_COMPLETE_MS }
          }
          return { state: { ...s, build: null, buildAttempt: undefined, held: false } }
        }
        case "cancelled":
          return { state: { ...s, build: null, buildAttempt: undefined, held: false } }
        case "error": {
          // Another build's failure, only if this page was showing that build
          // and no click of its own is waiting.
          const shown = showing && (s.buildAttempt === undefined || s.buildAttempt === m.attempt)
          const report = !own && shown && !clickOpen(s)
          return { state: { ...s, build: null, buildAttempt: undefined, held: false, buildError: report ? failedText(m.error) : s.buildError } }
        }
        default:
          return { state: s }
      }
    }

    case "status": {
      const st = action.status
      let s = state
      const click = s.click
      const ok = stamped(s, st.boot, st.rev, true)
      if (click && !click.settled) {
        if (st.running && st.attempt === click.attempt) {
          s = confirm(s, st.boot, st.rev)
        } else {
          const mine = (st.outcomes ?? []).filter((o) => o.attempt === click.attempt)
          // Newest first. Once confirmed, only how its build ended counts: a
          // refusal of the same id belongs to another request.
          const pick = [...mine].reverse().find((o) => !click.confirmed || o.phase !== "refused")
          if (pick) {
            s = settleWith(s, pick.phase, pick.error)
          } else if (click.confirmed && ok.state) {
            // A newer reply with no build for it and no result: the Pi
            // restarted, or its result fell out of the kept history.
            const restarted = click.confirmedBoot !== undefined && st.boot !== click.confirmedBoot
            const later = click.confirmedRev === undefined || st.rev > click.confirmedRev
            if (restarted || later) s = settle(s, null, UNKNOWN_NOTICE)
          }
        }
      }
      const showedPiBuild = s.build !== null && !s.held
      const shownAttempt = s.buildAttempt
      if (!ok.state) return { state: s }
      s = { ...s, boot: ok.state.boot, rev: ok.state.rev, retired: ok.state.retired, lost: ok.state.lost }
      if (st.running) return { state: { ...s, build: progressOf(st), buildAttempt: st.attempt, held: false, buildError: null } }
      // A build this page was showing ended in an error it did not hear about.
      const missedError =
        showedPiBuild &&
        !clickOpen(s) &&
        st.lastPhase === "error" &&
        st.lastAttempt !== s.click?.attempt &&
        (shownAttempt === undefined || shownAttempt === st.lastAttempt)
      return {
        state: { ...s, build: null, buildAttempt: undefined, held: false, buildError: missedError ? failedText(st.lastError) : s.buildError },
      }
    }

    case "statusLost": {
      // Do not keep a bar (and a disabled Export) up forever. The revision is
      // kept, so an older event cannot bring a finished build back.
      let s: ExportState = { ...state, lost: true, build: null, buildAttempt: undefined, held: false }
      if (s.click?.confirmed && !s.click.settled) s = settle(s, null, UNKNOWN_NOTICE)
      return { state: s }
    }

    case "releaseHold":
      if (state.held && state.boot === action.boot && state.rev === action.rev) {
        return { state: { ...state, build: null, buildAttempt: undefined, held: false } }
      }
      return { state }

    case "frameError": {
      const c = state.click
      if (c?.attempt !== action.attempt || c.settled) return { state }
      if (action.refused) {
        // A refusal of a reused id cannot undo a build the Pi confirmed.
        return { state: c.confirmed ? state : settleWith(state, "refused") }
      }
      return { state: settle(state, action.error, null) }
    }

    case "tick": {
      const c = state.click
      if (c && c.attempt === action.attempt && !c.confirmed && !c.settled && !c.expired && action.now - c.at >= CLICK_GRACE_MS) {
        return { state: { ...withClick(state, { expired: true }), clickNotice: UNCONFIRMED_NOTICE } }
      }
      return { state }
    }
  }
}

/** Whether the click waits for the Pi to confirm it (a tick ends that). */
export function clickPending(s: ExportState): boolean {
  const c = s.click
  return c !== undefined && !c.confirmed && !c.settled && !c.expired
}

/** The bar to show: the Pi's build, else the starting bar of a click still in flight. */
export function shownBar(s: ExportState): ExportProgress | null {
  if (s.build) return s.build
  return clickOpen(s) ? { routes: 0, total: 0, routesDone: false } : null
}

/** The messages to show: this click's result first, then another build's error. */
export function shownMessages(s: ExportState): { error: string | null; notice: string | null } {
  if (s.clickError || s.clickNotice) return { error: s.clickError, notice: s.clickNotice }
  return { error: s.buildError, notice: null }
}

/** What an error body the download frame loaded says: its text, and whether it is a refusal. */
export function frameErrorOf(body: string): { error: string; refused: boolean } {
  const text = body.trim()
  try {
    const parsed = JSON.parse(text) as { error?: unknown; phase?: unknown }
    if (typeof parsed.error === "string" && parsed.error) return { error: parsed.error, refused: parsed.phase === "refused" }
  } catch {
    // not JSON
  }
  return { error: text.slice(0, 200) || "The download failed.", refused: false }
}

export function exportPercent(progress: ExportProgress): number {
  if (progress.routesDone) return 100
  if (progress.total <= 0) return 0
  // 100 is kept for the finishing phase.
  return Math.min(99, Math.round((progress.routes / progress.total) * 100))
}

export function exportLabel(progress: ExportProgress): string {
  if (progress.routesDone || (progress.total > 0 && progress.routes >= progress.total)) return "Finishing export…"
  if (progress.total === 0) return "Starting export…"
  return `Building export: ${progress.routes.toLocaleString()} of ${progress.total.toLocaleString()} routes`
}

/** A fresh id for one Export click. */
export function newAttemptId(): string {
  return Math.random().toString(36).slice(2, 12) + Date.now().toString(36)
}
