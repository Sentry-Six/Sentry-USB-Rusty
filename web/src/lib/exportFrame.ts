/**
 * The drive-data download runs in one hidden frame on the document body, so
 * leaving the Drives page while the Pi builds does not cancel it. Without a
 * `download` attribute, a refusal or error body loads in the frame instead of
 * being saved as drive-data.json; its text is handed to the listening page.
 */
export const EXPORT_FRAME = "drive-export-download"
export const EXPORT_PATH = "/api/drives/data/download"

type FrameListener = (attempt: string, body: string) => void
const listeners = new Set<FrameListener>()

/** Listens for error bodies loaded in the frame; returns the unsubscribe. */
export function onExportFrameError(listener: FrameListener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Hands a document the frame loaded to the listeners, if it is an export reply with a body. */
export function reportExportFrameLoad(href: string, body: string): void {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return
  }
  if (url.pathname !== EXPORT_PATH) return
  const attempt = url.searchParams.get("attempt")
  if (attempt && body.trim()) listeners.forEach((listener) => listener(attempt, body))
}

/** The download frame, made on first use. */
export function exportFrame(): HTMLIFrameElement {
  const found = document.querySelector<HTMLIFrameElement>(`iframe[name="${EXPORT_FRAME}"]`)
  if (found) return found
  const frame = document.createElement("iframe")
  frame.name = EXPORT_FRAME
  frame.title = "Drive data download"
  frame.hidden = true
  frame.addEventListener("load", () => {
    try {
      const doc = frame.contentDocument
      if (doc) reportExportFrameLoad(doc.location.href, doc.body?.textContent ?? "")
    } catch {
      // not readable: nothing to report
    }
  })
  document.body.append(frame)
  return frame
}
