import { useEffect, useRef, useState } from "react"
import { wsClient } from "@/lib/ws"
import type { UpdateStatus, Updates } from "./useUpdates"

// Installing the uploaded update file, followed the way useUpdates follows
// a release install: the `update_status` topic, then a reconnect that needs
// a new boot and the expected version.

/** The sentence in an `{"error": …}` reply, or `fallback`. */
export async function replyError(response: Response, fallback: string): Promise<string> {
  try {
    const data = await response.json() as { error?: string }
    if (data.error) return data.error
  } catch {
    /* Not JSON */
  }
  return fallback
}

export function useFileInstall() {
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>("idle")
  const [updateError, setUpdateError] = useState<string | null>(null)
  const [updateMessage, setUpdateMessage] = useState<string | null>(null)
  const [installedVersion, setInstalledVersion] = useState<string | null>(null)
  const [previousVersion, setPreviousVersion] = useState<string | null>(null)
  const [showModal, setShowModal] = useState(false)
  const [downloadPercent, setDownloadPercent] = useState<number | null>(null)
  const stop = useRef<(() => void) | null>(null)

  useEffect(() => () => stop.current?.(), [])

  async function install(targetVersion: string, currentVersion: string | null) {
    stop.current?.()
    setUpdateStatus("checking")
    setUpdateError(null)
    setUpdateMessage(null)
    setShowModal(true)
    setDownloadPercent(null)
    setInstalledVersion(targetVersion)
    setPreviousVersion(currentVersion)

    let preBootId: string | null = null
    try {
      const response = await fetch("/api/system/version", { cache: "no-store" })
      if (response.ok) preBootId = (await response.json()).boot_id || null
    } catch {
      /* gate refuses success without a baseline */
    }

    let sawRestartPending = false
    let enteredReconnect = false
    let reconnected = false
    const timers = new Set<ReturnType<typeof setTimeout>>()
    const later = (run: () => void, ms: number) => {
      const timer = setTimeout(() => { timers.delete(timer); run() }, ms)
      timers.add(timer)
      return timer
    }
    let poll: ReturnType<typeof setInterval> | null = null
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null

    const unsubscribe = wsClient.subscribe("update_status", (data: unknown) => {
      const message = data as { status?: string; message?: string; error?: string; percent?: number | null }
      if (message.error) {
        cleanup()
        fail(message.error)
        return
      }
      if (message.status) {
        const statusMap: Record<string, UpdateStatus> = {
          checking: "checking",
          remounting: "installing",
          downloading: "downloading",
          installing: "installing",
          updating_scripts: "updating_scripts",
          restarting: "restarting",
        }
        setUpdateStatus(statusMap[message.status] || "installing")
      }
      setDownloadPercent(message.status === "downloading" && typeof message.percent === "number" ? message.percent : null)
      if (message.status === "complete") sawRestartPending = true
      if (message.status === "restarting") {
        sawRestartPending = true
        later(enterReconnect, 3000)
      }
      if (message.message) setUpdateMessage(message.message)
    })

    const unsubscribeStatus = wsClient.onStatusChange((connected) => {
      if (!connected && sawRestartPending) enterReconnect()
    })

    function cleanup() {
      unsubscribe()
      unsubscribeStatus()
      if (fallbackTimer) clearTimeout(fallbackTimer)
    }

    function stopAll() {
      cleanup()
      if (poll) clearInterval(poll)
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
    }
    stop.current = stopAll

    function fail(error: string) {
      setShowModal(false)
      setUpdateStatus("error")
      setUpdateError(error)
      setUpdateMessage(null)
    }

    function enterReconnect() {
      if (enteredReconnect) return
      enteredReconnect = true
      cleanup()
      setUpdateStatus("reconnecting")
      setUpdateMessage("Waiting for device to come back online...")
      const norm = (value: string) => value.replace(/^v/, "")

      poll = setInterval(async () => {
        try {
          const response = await fetch("/api/system/version", { cache: "no-store" })
          if (!response.ok) return
          const data = await response.json()
          const polled = (data.version || "").trim()
          const bootId = data.boot_id || null
          if (!preBootId || !bootId || bootId === preBootId) return
          if (norm(polled) !== norm(targetVersion)) return
          reconnected = true
          if (poll) clearInterval(poll)
          setUpdateStatus("done")
          setUpdateMessage(`Update complete — now running ${polled}`)
          later(() => {
            setShowModal(false)
            setUpdateStatus("idle")
            setUpdateMessage(null)
            // Reload cached chunks and hooks against the installed backend.
            window.location.reload()
          }, 6000)
        } catch {
          /* Still restarting */
        }
      }, 3000)
      later(() => {
        if (reconnected) return
        if (poll) clearInterval(poll)
        setShowModal(false)
        setUpdateStatus("idle")
        setUpdateMessage(null)
        setUpdateError("Update may still be in progress. Refresh the page in a moment.")
      }, 180000)
    }

    try {
      const response = await fetch("/api/system/update-file/install", { method: "POST" })
      if (!response.ok) {
        cleanup()
        fail(await replyError(response, "Failed to start update"))
        return
      }
      // Fallback when no progress or restart event arrives over WebSocket.
      fallbackTimer = setTimeout(enterReconnect, 120000)
    } catch {
      cleanup()
      fail("Failed to start update")
    }
  }

  const installing = updateStatus !== "idle" && updateStatus !== "error" && updateStatus !== "done"

  // The shape the release install's progress dialog reads.
  const progress: Updates = {
    version: previousVersion, developerBuild: false, updateStatus, updateError, updateMessage, installedVersion,
    checking: false, stable: null, prerelease: null, revert: null, revertPrerelease: null, showModal, downloadPercent, installing,
    check: async () => {}, install: async () => {}, closeModal: () => setShowModal(false),
  }

  return { progress, install, installing, updateStatus, updateError, clearError: () => setUpdateError(null) }
}
