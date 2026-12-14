import assert from "node:assert/strict"
import test from "node:test"

import type { DriveExportStatus } from "./api.ts"
import {
  CANCELLED_NOTICE,
  CLICK_GRACE_MS,
  exportLabel,
  exportPercent,
  frameErrorOf,
  initialExportState,
  reduceExport,
  REFUSED_NOTICE,
  shownBar,
  shownMessages,
  UNCONFIRMED_NOTICE,
  UNKNOWN_NOTICE,
  type ExportAction,
  type ExportMessage,
  type ExportState,
} from "./driveExport.ts"

const status = (over: Partial<DriveExportStatus> = {}): DriveExportStatus => ({
  running: false,
  routes: 0,
  total: 0,
  routesDone: false,
  boot: 7,
  rev: 1,
  ...over,
})

function run(...actions: ExportAction[]): ExportState {
  return actions.reduce((s, a) => reduceExport(s, a).state, initialExportState)
}

const msg = (message: ExportMessage): ExportAction => ({ type: "message", message })
const st = (over: Partial<DriveExportStatus> = {}): ExportAction => ({ type: "status", status: status(over) })
const click = (attempt = "mine", now = 1000): ExportAction => ({ type: "click", attempt, now })

test("the bar follows the Pi, newest stamp first, from either connection", () => {
  let s = run(st({ rev: 5, running: true, routes: 100, total: 600 }))
  assert.deepEqual(shownBar(s), { routes: 100, total: 600, routesDone: false })
  s = reduceExport(s, msg({ phase: "progress", boot: 7, rev: 4, routes: 50, total: 600 })).state
  assert.equal(shownBar(s)?.routes, 100, "an older event queued on the WebSocket")
  s = reduceExport(s, msg({ phase: "progress", boot: 7, rev: 6, routes: 400, total: 600 })).state
  assert.equal(shownBar(s)?.routes, 400)
  s = reduceExport(s, st({ rev: 6 })).state
  assert.equal(shownBar(s)?.routes, 400, "the same revision again changes nothing")
})

test("only a status reply moves the page to another boot", () => {
  let s = run(st({ boot: 7, rev: 9, running: true, routes: 1, total: 9 }))
  const step = reduceExport(s, msg({ phase: "progress", boot: 8, rev: 1, routes: 5, total: 9 }))
  assert.equal(step.refresh, true, "an event from an unknown boot asks for a fresh read")
  assert.equal(shownBar(step.state)?.routes, 1)
  s = reduceExport(step.state, st({ boot: 8, rev: 1 })).state
  assert.equal(shownBar(s), null, "the restarted Pi is idle")
  s = reduceExport(s, msg({ phase: "progress", boot: 7, rev: 10, routes: 3, total: 9 })).state
  assert.equal(shownBar(s), null, "a late event from the retired boot is dropped")
  s = reduceExport(s, st({ boot: 7, rev: 11, running: true })).state
  assert.equal(shownBar(s), null, "a late reply from the retired boot too")
})

test("messages move the bar through a build", () => {
  let step = reduceExport(run(st()), msg({ phase: "starting", boot: 7, rev: 2 }))
  assert.deepEqual(shownBar(step.state), { routes: 0, total: 0, routesDone: false })
  step = reduceExport(step.state, msg({ phase: "progress", boot: 7, rev: 3, routes: 200, total: 600 }))
  step = reduceExport(step.state, msg({ phase: "complete", boot: 7, rev: 4 }))
  assert.deepEqual(shownBar(step.state), { routes: 600, total: 600, routesDone: true }, "full bar while the download starts")
  assert.equal(step.holdFor, 2000)
  const held = step.state
  assert.equal(shownBar(reduceExport(held, { type: "releaseHold", boot: 7, rev: 3 }).state)?.total, 600, "an old hold timer")
  assert.equal(shownBar(reduceExport(held, { type: "releaseHold", boot: 7, rev: 4 }).state), null)
  const empty = reduceExport(run(st(), msg({ phase: "starting", boot: 7, rev: 2 })), msg({ phase: "complete", boot: 7, rev: 3 }))
  assert.equal(shownBar(empty.state), null, "an empty export does not hold a bar")
  assert.equal(shownBar(run(st(), msg({ phase: "starting", boot: 7, rev: 2 }), msg({ phase: "cancelled", boot: 7, rev: 3 }))), null)
})

test("a click shows a starting bar until the Pi answers or the grace period ends", () => {
  let s = run(st(), click())
  assert.deepEqual(shownBar(s), { routes: 0, total: 0, routesDone: false })
  s = reduceExport(s, st({ rev: 9 })).state
  assert.ok(shownBar(s), "a newer idle reply before the Pi saw the click keeps it")
  s = reduceExport(s, msg({ phase: "complete", attempt: "other", boot: 7, rev: 10 })).state
  assert.ok(shownBar(s), "another build ending keeps it")
  assert.equal(reduceExport(s, { type: "tick", attempt: "mine", now: 1000 + CLICK_GRACE_MS - 1 }).state.click?.expired, false)
  assert.equal(reduceExport(s, { type: "tick", attempt: "older", now: 1000 + CLICK_GRACE_MS }).state.click?.expired, false, "an older click's timer")
  s = reduceExport(s, { type: "tick", attempt: "mine", now: 1000 + CLICK_GRACE_MS }).state
  assert.equal(shownBar(s), null)
  assert.equal(shownMessages(s).notice, UNCONFIRMED_NOTICE)
  s = reduceExport(s, msg({ phase: "starting", attempt: "mine", boot: 7, rev: 11 })).state
  assert.equal(shownMessages(s).notice, null, "a late start clears the notice")
  assert.ok(shownBar(s))
})

test("a refused click: notice, no bar, or the build that turned it away", () => {
  let s = run(st(), click(), msg({ phase: "refused", attempt: "mine", boot: 7, rev: 2, running: false }))
  assert.equal(shownBar(s), null)
  assert.deepEqual(shownMessages(s), { error: null, notice: REFUSED_NOTICE })
  s = run(st(), click(), msg({ phase: "refused", attempt: "mine", boot: 7, rev: 2, running: true, routes: 4, total: 9 }))
  assert.deepEqual(shownBar(s), { routes: 4, total: 9, routesDone: false })
  assert.equal(shownMessages(s).notice, REFUSED_NOTICE)
  const step = reduceExport(run(st(), click()), msg({ phase: "refused", attempt: "mine", boot: 7, rev: 2 }))
  assert.equal(step.refresh, true, "a refusal asks for a reconciling read")
  // A refusal of someone else's click does nothing for this page.
  s = run(st(), click(), msg({ phase: "refused", attempt: "xyz", boot: 7, rev: 2, running: false }))
  assert.ok(shownBar(s))
  assert.equal(shownMessages(s).notice, null)
})

test("a refusal from a retired boot does not change the bar", () => {
  let s = run(st({ boot: 7, rev: 3 }), click(), st({ boot: 8, rev: 1 }))
  s = reduceExport(s, msg({ phase: "refused", attempt: "mine", boot: 7, rev: 4, running: true, routes: 2, total: 9 })).state
  assert.deepEqual(shownBar(s), null, "the old boot's build is not shown")
  assert.equal(shownMessages(s).notice, REFUSED_NOTICE, "the refusal of this click is still a fact")
})

test("a late refusal does not replace this click's result", () => {
  const s = run(st(), click(), msg({ phase: "error", attempt: "mine", error: "disk full", boot: 7, rev: 3 }), msg({ phase: "refused", attempt: "mine", boot: 7, rev: 4 }))
  assert.deepEqual(shownMessages(s), { error: "Export failed: disk full", notice: null })
})

test("progress for this click confirms it when its start was missed", () => {
  const s = run(st(), click(), msg({ phase: "progress", attempt: "mine", routes: 200, total: 1000, boot: 7, rev: 3 }), msg({ phase: "refused", attempt: "mine", boot: 7, rev: 4, running: true, routes: 200, total: 1000 }))
  assert.equal(shownMessages(s).notice, null, "another client reusing the id cannot undo this build")
  assert.equal(shownBar(s)?.routes, 200)
})

test("another build's start or error does not erase this click's result", () => {
  let s = run(st(), click(), msg({ phase: "error", attempt: "mine", error: "disk full", boot: 7, rev: 3 }))
  s = reduceExport(s, msg({ phase: "starting", attempt: "other", boot: 7, rev: 4 })).state
  s = reduceExport(s, msg({ phase: "error", attempt: "other", error: "other failure", boot: 7, rev: 5 })).state
  assert.deepEqual(shownMessages(s), { error: "Export failed: disk full", notice: null })
})

test("another build's error clears when a new build is seen running, however it is seen", () => {
  let s = run(st(), msg({ phase: "starting", attempt: "a", boot: 7, rev: 2 }), msg({ phase: "error", attempt: "a", error: "disk full", boot: 7, rev: 3 }))
  assert.equal(shownMessages(s).error, "Export failed: disk full")
  s = reduceExport(s, st({ rev: 4, running: true, attempt: "b" })).state
  assert.equal(shownMessages(s).error, null, "a status reply found the next build")
  const viaEvent = run(st(), msg({ phase: "starting", attempt: "a", boot: 7, rev: 2 }), msg({ phase: "error", attempt: "a", error: "disk full", boot: 7, rev: 3 }), msg({ phase: "progress", attempt: "c", boot: 7, rev: 5, routes: 1, total: 9 }))
  assert.equal(shownMessages(viaEvent).error, null, "progress of the next build, its start missed")
  s = reduceExport(s, msg({ phase: "starting", attempt: "b", boot: 7, rev: 4 })).state
  s = reduceExport(s, msg({ phase: "complete", attempt: "b", boot: 7, rev: 5 })).state
  assert.equal(shownMessages(s).error, null)
})

test("a status reply tells the click what it missed", () => {
  let s = run(st(), click(), st({ rev: 4, outcomes: [{ phase: "error", error: "disk full", attempt: "mine" }] }))
  assert.equal(shownMessages(s).error, "Export failed: disk full")
  s = run(st(), click(), st({ rev: 4, running: true, attempt: "x", outcomes: [{ phase: "refused", attempt: "mine" }] }))
  assert.equal(shownMessages(s).notice, REFUSED_NOTICE)
  s = run(st(), click(), st({ rev: 4, outcomes: [{ phase: "cancelled", attempt: "mine" }] }))
  assert.equal(shownMessages(s).notice, CANCELLED_NOTICE)
  s = run(st(), click(), st({ rev: 4, outcomes: [{ phase: "complete", attempt: "mine" }] }))
  assert.deepEqual(shownMessages(s), { error: null, notice: null })
  assert.equal(s.click?.settled, true)
  s = run(st(), click(), st({ rev: 4, running: true, attempt: "mine", outcomes: [{ phase: "error", attempt: "mine" }] }))
  assert.equal(s.click?.confirmed, true, "a running build for this id is this click, not an old result")
  assert.equal(shownMessages(s).error, null)
})

test("once confirmed, a click's build result outweighs a refusal of the same id", () => {
  let s = run(st(), click(), msg({ phase: "starting", attempt: "mine", boot: 7, rev: 2 }))
  s = reduceExport(s, st({ rev: 6, outcomes: [{ phase: "error", error: "disk full", attempt: "mine" }, { phase: "refused", attempt: "mine" }] })).state
  assert.deepEqual(shownMessages(s), { error: "Export failed: disk full", notice: null })
  s = run(st(), click(), msg({ phase: "starting", attempt: "mine", boot: 7, rev: 2 }), st({ rev: 6, outcomes: [{ phase: "refused", attempt: "mine" }] }))
  assert.equal(shownMessages(s).notice, UNKNOWN_NOTICE, "a refusal of the same id is not this build's result; the Pi has none")
  s = run(st(), click(), msg({ phase: "starting", attempt: "mine", boot: 7, rev: 2 }), st({ rev: 6, running: true, attempt: "mine", outcomes: [{ phase: "refused", attempt: "mine" }] }))
  assert.equal(s.click?.settled, false, "still running: a refusal of the same id does not settle it")
  s = run(st(), click(), st({ rev: 6, outcomes: [{ phase: "error", attempt: "mine" }, { phase: "refused", attempt: "mine" }] }))
  assert.equal(shownMessages(s).notice, REFUSED_NOTICE, "unconfirmed: the newest result for the id wins")
})

test("a reply that drops a build this page showed reports its missed error", () => {
  let s = run(st(), msg({ phase: "starting", attempt: "a", boot: 7, rev: 2 }))
  s = reduceExport(s, st({ rev: 3, lastPhase: "error", lastError: "disk full", lastAttempt: "a" })).state
  assert.equal(shownMessages(s).error, "Export failed: disk full")
  s = run(st(), st({ rev: 3, lastPhase: "error", lastError: "disk full" }))
  assert.equal(shownMessages(s).error, null, "only a page that was showing that build")
})

test("the frame's error body settles the click", () => {
  let s = run(st(), click(), { type: "frameError", attempt: "mine", error: "Sentry USB is stopping.", refused: false })
  assert.deepEqual(shownMessages(s), { error: "Sentry USB is stopping.", notice: null })
  assert.equal(shownBar(s), null)
  s = run(st(), click(), { type: "frameError", attempt: "old", error: "x", refused: false })
  assert.equal(shownMessages(s).error, null, "another click's frame")
  s = run(st(), click(), { type: "frameError", attempt: "mine", error: "busy", refused: true })
  assert.equal(shownMessages(s).notice, REFUSED_NOTICE, "a refusal body is a refusal")
  s = run(st(), click(), msg({ phase: "starting", attempt: "mine", boot: 7, rev: 2 }), { type: "frameError", attempt: "mine", error: "busy", refused: true })
  assert.equal(s.click?.settled, false, "a refusal of a reused id cannot undo a confirmed build")
  assert.deepEqual(frameErrorOf('{"error":"No acceptable content encoding."}'), { error: "No acceptable content encoding.", refused: false })
  assert.deepEqual(frameErrorOf('{"error":"Busy.","phase":"refused"}'), { error: "Busy.", refused: true })
  assert.deepEqual(frameErrorOf("Unauthorized"), { error: "Unauthorized", refused: false })
  assert.deepEqual(frameErrorOf("   "), { error: "The download failed.", refused: false })
})

test("lost status drops the bar but not a waiting click; the next reply applies", () => {
  let s = run(st({ rev: 5, running: true, routes: 1, total: 9 }), { type: "statusLost" })
  assert.equal(shownBar(s), null)
  assert.equal(shownBar(reduceExport(s, msg({ phase: "progress", boot: 7, rev: 4, routes: 3, total: 9 })).state), null, "an older event cannot bring a build back")
  assert.equal(shownBar(reduceExport(s, msg({ phase: "progress", boot: 7, rev: 5, routes: 3, total: 9 })).state), null, "nor one at the same revision")
  s = reduceExport(s, st({ rev: 5, running: true, routes: 2, total: 9 })).state
  assert.equal(shownBar(s)?.routes, 2, "a status reply at the same revision rebuilds the view")
  s = run(st(), click(), { type: "statusLost" })
  assert.ok(shownBar(s), "the click still waits for the Pi")
})

test("a confirmed click keeps its bar until its result is known", () => {
  // The first status read has not come back: the start event cannot set the boot.
  let s = run(click(), msg({ phase: "starting", attempt: "mine", boot: 7, rev: 1 }))
  assert.equal(s.click?.confirmed, true)
  assert.ok(shownBar(s), "Export stays greyed while its build runs")
  s = reduceExport(s, msg({ phase: "progress", attempt: "mine", boot: 7, rev: 2, routes: 5, total: 9 })).state
  assert.ok(shownBar(s))
  s = reduceExport(s, st({ boot: 7, rev: 3, running: true, attempt: "mine", routes: 6, total: 9 })).state
  assert.equal(shownBar(s)?.routes, 6)
})

test("a confirmed click whose build the Pi lost says so", () => {
  let s = run(st(), click(), msg({ phase: "starting", attempt: "mine", boot: 7, rev: 2 }))
  s = reduceExport(s, st({ boot: 8, rev: 1 })).state
  assert.equal(shownMessages(s).notice, UNKNOWN_NOTICE, "the Pi restarted")
  assert.equal(shownBar(s), null)
  s = run(st(), click(), msg({ phase: "starting", attempt: "mine", boot: 7, rev: 2 }), st({ rev: 1 }))
  assert.equal(s.click?.settled, false, "a reply older than the confirmation says nothing")
  s = run(st(), click(), msg({ phase: "starting", attempt: "mine", boot: 7, rev: 2 }), { type: "statusLost" })
  assert.equal(shownMessages(s).notice, UNKNOWN_NOTICE, "lost contact")
  s = reduceExport(s, st({ rev: 9, outcomes: [{ phase: "complete", attempt: "mine" }] })).state
  assert.equal(shownMessages(s).notice, UNKNOWN_NOTICE, "settled: a later result does not replace it")
})

test("another build's failure is shown only for a build this page was showing", () => {
  let s = run(st(), msg({ phase: "error", attempt: "x", error: "disk full", boot: 7, rev: 2 }))
  assert.equal(shownMessages(s).error, null, "never shown")
  s = run(st(), msg({ phase: "starting", attempt: "a", boot: 7, rev: 2 }), click(), msg({ phase: "error", attempt: "a", error: "disk full", boot: 7, rev: 3 }))
  assert.equal(shownMessages(s).error, null, "not while this page's click waits")
  s = run(st(), click(), msg({ phase: "complete", attempt: "mine", boot: 7, rev: 3 }), msg({ phase: "error", attempt: "z", error: "disk full", boot: 7, rev: 4 }))
  assert.equal(shownMessages(s).error, null, "after a successful click, an unseen build's failure")
})

test("a refusal carrying a running build clears the last build's error", () => {
  let s = run(st(), msg({ phase: "starting", attempt: "a", boot: 7, rev: 2 }), msg({ phase: "error", attempt: "a", error: "disk full", boot: 7, rev: 3 }))
  assert.ok(shownMessages(s).error)
  s = reduceExport(s, msg({ phase: "refused", attempt: "other", boot: 7, rev: 5, running: true, routes: 1, total: 9 })).state
  assert.equal(shownMessages(s).error, null)
})

test("an ended build's id does not hide the next shown build's failure", () => {
  let s = run(st(), msg({ phase: "starting", attempt: "A", boot: 7, rev: 2 }), msg({ phase: "complete", attempt: "A", boot: 7, rev: 3 }))
  // Another client's build B, first seen through a refusal that carries it.
  s = reduceExport(s, msg({ phase: "refused", attempt: "not-mine", boot: 7, rev: 5, running: true, routes: 1, total: 9 })).state
  s = reduceExport(s, msg({ phase: "error", attempt: "B", error: "disk full", boot: 7, rev: 6 })).state
  assert.equal(shownMessages(s).error, "Export failed: disk full")
})

test("the completion bar comes from the completion itself", () => {
  const s = run(st(), msg({ phase: "complete", boot: 7, rev: 4, routes: 900, total: 900, routesDone: true }))
  assert.deepEqual(shownBar(s), { routes: 900, total: 900, routesDone: true }, "its progress events were missed")
})

test("a new click clears the last click's result", () => {
  const s = run(st(), click("a"), msg({ phase: "refused", attempt: "a", boot: 7, rev: 2 }), click("b", 2000))
  assert.deepEqual(shownMessages(s), { error: null, notice: null })
  assert.ok(shownBar(s))
})

test("label and percent follow the build", () => {
  const n = (v: number) => v.toLocaleString()
  assert.equal(exportLabel({ routes: 0, total: 0, routesDone: false }), "Starting export…")
  assert.equal(exportLabel({ routes: 9800, total: 14817, routesDone: false }), `Building export: ${n(9800)} of ${n(14817)} routes`)
  assert.equal(exportLabel({ routes: 14817, total: 14817, routesDone: false }), "Finishing export…")
  assert.equal(exportLabel({ routes: 0, total: 0, routesDone: true }), "Finishing export…", "an empty route list")
  assert.equal(exportPercent({ routes: 9800, total: 14817, routesDone: false }), 66)
  assert.equal(exportPercent({ routes: 14800, total: 14817, routesDone: false }), 99, "100 is kept for finishing")
  assert.equal(exportPercent({ routes: 0, total: 0, routesDone: false }), 0)
  assert.equal(exportPercent({ routes: 0, total: 0, routesDone: true }), 100)
})
