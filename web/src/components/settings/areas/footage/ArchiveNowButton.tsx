import { useEffect, useRef, useState } from "react"
import { CachedIcon, CheckCircleIcon, ErrorIcon, ProgressActivityIcon } from "@/components/icons"
import { RowButton } from "@/components/settings/rows/SettingsRows"

type State = "idle" | "loading" | "success" | "error"

/** Starts an archive run now, as the old actions rail's Archive Sync did. */
export function ArchiveNowButton() {
  const [state, setState] = useState<State>("idle")
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

  async function run() {
    if (timer.current) clearTimeout(timer.current)
    setState("loading")
    let ok = false
    try {
      ok = (await fetch("/api/system/trigger-sync", { method: "POST" })).ok
    } catch { /* shown below */ }
    setState(ok ? "success" : "error")
    timer.current = setTimeout(() => setState("idle"), 3000)
  }

  const Icon = state === "loading" ? ProgressActivityIcon : state === "success" ? CheckCircleIcon : state === "error" ? ErrorIcon : CachedIcon
  return (
    <RowButton kind="primary" disabled={state === "loading"} onClick={() => void run()} aria-live="polite">
      <Icon className={state === "loading" ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} />
      {state === "success" ? "Triggered" : state === "error" ? "Sync failed" : "Archive now"}
    </RowButton>
  )
}
