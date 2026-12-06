import { useEffect, useRef, useState } from "react"
import { RowButton } from "@/components/settings/rows/SettingsRows"

const LABELS = { idle: "Send a test", sending: "Sending…", sent: "Test sent", failed: "Failed to send" }

/** Sends a test notification to the paired phones, as "Send Test Notification" did. */
export function SendTestButton() {
  const [state, setState] = useState<keyof typeof LABELS>("idle")
  const reset = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (reset.current) clearTimeout(reset.current) }, [])

  async function send() {
    if (reset.current) clearTimeout(reset.current)
    setState("sending")
    const sent = await fetch("/api/notifications/test", { method: "POST" }).then((response) => response.ok, () => false)
    setState(sent ? "sent" : "failed")
    reset.current = setTimeout(() => setState("idle"), 3000)
  }

  return (
    <RowButton disabled={state === "sending"} onClick={() => void send()}
      className={state === "sent" ? "text-emerald-400" : state === "failed" ? "text-red-400" : undefined}>
      <span aria-live="polite">{LABELS[state]}</span>
    </RowButton>
  )
}
