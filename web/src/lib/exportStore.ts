import { frameErrorOf, initialExportState, reduceExport, type ExportAction, type ExportState } from "./driveExport.ts"
import { onExportFrameError } from "./exportFrame.ts"

/**
 * The export bar's state for the life of the page, not of the Drives view:
 * a click, and what the download frame reports for it, survive leaving
 * Drives and coming back.
 */
let state: ExportState = initialExportState
const listeners = new Set<() => void>()
let refresh: (() => void) | null = null

export function getExportState(): ExportState {
  return state
}

export function subscribeExport(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** How to read the status again when a step asks; set while the Drives view is open. */
export function setExportRefresh(read: (() => void) | null): void {
  refresh = read
}

export function dispatchExport(action: ExportAction): void {
  const step = reduceExport(state, action)
  state = step.state
  if (step.holdFor) {
    const { boot, rev } = state
    window.setTimeout(() => dispatchExport({ type: "releaseHold", boot, rev }), step.holdFor)
  }
  if (step.refresh) refresh?.()
  listeners.forEach((listener) => listener())
}

onExportFrameError((attempt, body) => dispatchExport({ type: "frameError", attempt, ...frameErrorOf(body) }))

/** Tests only: start over. */
export function resetExportState(): void {
  state = initialExportState
}
