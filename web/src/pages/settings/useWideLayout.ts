import { useSyncExternalStore } from "react"

/** The two-pane layout needs this much room; below it the list and the area take turns. */
const WIDE = "(min-width: 1024px)"

function subscribe(listener: () => void): () => void {
  const query = window.matchMedia(WIDE)
  query.addEventListener("change", listener)
  return () => query.removeEventListener("change", listener)
}

/** Whether the window is wide enough for the list and an area side by side. */
export function useWideLayout(): boolean {
  return useSyncExternalStore(subscribe, () => window.matchMedia(WIDE).matches, () => true)
}
