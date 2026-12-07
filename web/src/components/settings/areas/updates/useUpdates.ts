import { useEffect, useRef, useState } from "react"
import { wsClient } from "@/lib/ws"

// Checking for and installing updates.

export type UpdateStatus =
  | "idle"
  | "checking_internet"
  | "checking"
  | "downloading"
  | "installing"
  | "updating_scripts"
  | "restarting"
  | "reconnecting"
  | "done"
  | "error"

export interface ReleaseInfo {
  version: string
  release_url: string
  release_notes: string
}

interface UpdateReply {
  error?: string
  current_version?: string
  update_available?: boolean
  latest_version?: string
  release_url?: string
  release_notes?: string
  stable?: { available?: boolean } & ReleaseInfo
  prerelease?: { available?: boolean } & ReleaseInfo
  revert_stable?: ReleaseInfo
  /** On a developer build: the latest pre-release, when the Pi takes pre-releases. */
  revert_prerelease?: ReleaseInfo
}

function release(info: ReleaseInfo): ReleaseInfo {
  return { version: info.version, release_url: info.release_url, release_notes: info.release_notes }
}

/** The offers in a `/api/system/update-status` or `/check-update` reply. */
function offers(data: UpdateReply) {
  const stable = data.stable?.available ? release(data.stable)
    : data.update_available ? { version: data.latest_version ?? "", release_url: data.release_url ?? "", release_notes: data.release_notes ?? "" }
      : null
  return {
    stable,
    prerelease: data.prerelease?.available ? release(data.prerelease) : null,
    revert: data.revert_stable ? release(data.revert_stable) : null,
    revertPrerelease: data.revert_prerelease ? release(data.revert_prerelease) : null,
  }
}

/** A version ending in "d" (`2026.49.5d`) is a developer build. */
export function isDeveloperVersion(version: string | null): boolean {
  return !!version && /\dd$/.test(version.trim())
}

export function useUpdates({ includePrerelease }: { includePrerelease: boolean }) {
  const [version, setVersion] = useState<string | null>(null)
  const [developerBuild, setDeveloperBuild] = useState(false)
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>("idle")
  const [updateError, setUpdateError] = useState<string | null>(null)
  const [updateMessage, setUpdateMessage] = useState<string | null>(null)
  const [installedVersion, setInstalledVersion] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  const [stable, setStable] = useState<ReleaseInfo | null>(null)
  const [prerelease, setPrerelease] = useState<ReleaseInfo | null>(null)
  const [revert, setRevert] = useState<ReleaseInfo | null>(null)
  const [revertPrerelease, setRevertPrerelease] = useState<ReleaseInfo | null>(null)
  const [showModal, setShowModal] = useState(false)
  const [downloadPercent, setDownloadPercent] = useState<number | null>(null)
  const initialRequest = useRef<AbortController | null>(null)

  useEffect(() => {
    let cancelled = false
    fetch("/api/system/version")
      .then((response) => response.json())
      .then((data: { version?: string; developer_build?: boolean }) => {
        if (cancelled) return
        const installed = data.version || "unknown"
        setVersion(installed)
        setDeveloperBuild(typeof data.developer_build === "boolean" ? data.developer_build : isDeveloperVersion(installed))
      })
      .catch(() => { if (!cancelled) setVersion("unknown") })
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    if (!showModal || updateStatus !== "done") return
    const timer = setTimeout(() => setShowModal(false), 3000)
    return () => clearTimeout(timer)
  }, [showModal, updateStatus])

  useEffect(() => {
    const controller = new AbortController()
    initialRequest.current = controller
    fetch("/api/system/update-status", { signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error("Could not read available updates. Check again.")
        return response.json()
      })
      .then((data: UpdateReply) => {
        if (controller.signal.aborted) return
        const found = offers(data)
        if (found.stable) setStable(found.stable)
        if (found.prerelease) setPrerelease(found.prerelease)
        if (found.revert) setRevert(found.revert)
        if (found.revertPrerelease) setRevertPrerelease(found.revertPrerelease)
      })
      .catch(() => { if (!controller.signal.aborted) setUpdateError("Could not read available updates. Check again.") })
    return () => controller.abort()
  }, [])

  async function check() {
    initialRequest.current?.abort()
    setChecking(true)
    setStable(null)
    setPrerelease(null)
    setRevert(null)
    setRevertPrerelease(null)
    setUpdateError(null)
    try {
      const url = "/api/system/check-update" + (includePrerelease ? "?include_prerelease=true" : "")
      const response = await fetch(url, { method: "POST" })
      if (!response.ok) throw new Error("Failed to check for updates")
      const data: UpdateReply = await response.json()
      if (data.error) {
        setUpdateError(data.error)
        return
      }
      const found = offers(data)
      setStable(found.stable)
      setPrerelease(found.prerelease)
      setRevert(found.revert)
      setRevertPrerelease(found.revertPrerelease)
      if (!found.stable && !found.prerelease && !found.revert && !found.revertPrerelease) {
        setUpdateStatus("done")
        setUpdateMessage(`You're up to date (${data.current_version || version})`)
        setTimeout(() => {
          setShowModal(false)
          setUpdateStatus("idle")
          setUpdateMessage(null)
        }, 4000)
      }
    } catch (error) {
      setUpdateError(error instanceof Error ? error.message : "Failed to check for updates")
    } finally {
      setChecking(false)
    }
  }

  async function install(targetVersion?: string) {
    initialRequest.current?.abort()
    setUpdateStatus("checking_internet")
    setUpdateError(null)
    setUpdateMessage("Checking internet connection...")
    setShowModal(true)
    setDownloadPercent(null)
    // Retain the target version while the pre-reboot daemon serves the old one.
    const preUpdateVersion = version
    let newVersion: string | null = targetVersion ?? null
    setInstalledVersion(newVersion)

    // Version files change before reboot, so require a new kernel boot_id.
    // Missing boot IDs never prove success; the watchdog handles that case.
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
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null

    const unsubscribe = wsClient.subscribe("update_status", (data: unknown) => {
      const message = data as { status?: string; message?: string; error?: string; output?: string; percent?: number | null }
      if (message.error) {
        cleanup()
        setShowModal(false)
        setUpdateStatus("error")
        setUpdateError(message.error)
        setUpdateMessage(null)
        return
      }
      if (message.status) {
        const statusMap: Record<string, UpdateStatus> = {
          checking_internet: "checking_internet",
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
      if (message.status === "complete") {
        sawRestartPending = true
        const updated = message.output?.match(/Updated to (\S+?)\.?\s*$/)
        if (updated) {
          newVersion = updated[1]
          setInstalledVersion(newVersion)
        }
      }
      if (message.status === "restarting") {
        sawRestartPending = true
        // The boot-id gate rejects polls that arrive before reboot.
        setTimeout(enterReconnect, 3000)
      }
      if (message.message) setUpdateMessage(message.message)
    })

    // A socket drop after restart begins is evidence to enter reconnect mode.
    const unsubscribeStatus = wsClient.onStatusChange((connected) => {
      if (!connected && sawRestartPending) enterReconnect()
    })

    function cleanup() {
      unsubscribe()
      unsubscribeStatus()
      if (fallbackTimer) clearTimeout(fallbackTimer)
    }

    function enterReconnect() {
      if (enteredReconnect) return
      enteredReconnect = true
      cleanup()
      setUpdateStatus("reconnecting")
      setUpdateMessage("Waiting for device to come back online...")

      const poll = setInterval(async () => {
        try {
          const response = await fetch("/api/system/version", { cache: "no-store" })
          if (!response.ok) return
          const data = await response.json()
          const polled = (data.version || "").trim()
          const bootId = data.boot_id || null
          // Require both a proven reboot and the expected version.
          if (!preBootId || !bootId || bootId === preBootId) return
          const norm = (value: string) => value.replace(/^v/, "")
          const versionOk = newVersion ? norm(polled) === norm(newVersion) : Boolean(polled) && polled !== preUpdateVersion
          if (!versionOk) return
          reconnected = true
          clearInterval(poll)
          setStable(null)
          setPrerelease(null)
          setRevert(null)
          setRevertPrerelease(null)
          setUpdateStatus("done")
          setUpdateMessage(`Update complete — now running ${newVersion || polled || "latest"}`)
          setTimeout(() => {
            setShowModal(false)
            setUpdateStatus("idle")
            setUpdateMessage(null)
            setInstalledVersion(null)
            // Reload cached chunks and hooks against the installed backend.
            window.location.reload()
          }, 6000)
        } catch {
          /* Still restarting */
        }
      }, 3000)
      setTimeout(() => {
        if (!reconnected) {
          clearInterval(poll)
          setShowModal(false)
          setUpdateStatus("idle")
          setUpdateMessage(null)
          setInstalledVersion(null)
          setUpdateError("Update may still be in progress. Refresh the page in a moment.")
        }
      }, 180000)
    }

    try {
      const checkResponse = await fetch("/api/system/check-internet")
      const checkData = await checkResponse.json()
      if (!checkData.connected) {
        cleanup()
        setShowModal(false)
        setUpdateStatus("error")
        setUpdateError("No internet connection. Connect to WiFi first.")
        setUpdateMessage(null)
        return
      }

      const response = await fetch("/api/system/update", {
        method: "POST",
        headers: targetVersion ? { "Content-Type": "application/json" } : {},
        body: targetVersion ? JSON.stringify({ version: targetVersion }) : undefined,
      })
      if (!response.ok) throw new Error("Failed to start update")

      // Fallback when no progress or restart event arrives over WebSocket.
      fallbackTimer = setTimeout(enterReconnect, 120000)
    } catch (error) {
      cleanup()
      setShowModal(false)
      setUpdateStatus("error")
      setUpdateError(error instanceof Error ? error.message : "Update failed")
      setUpdateMessage(null)
      setInstalledVersion(null)
      setRevert(null)
      setRevertPrerelease(null)
    }
  }

  const installing = updateStatus !== "idle" && updateStatus !== "error" && updateStatus !== "done"

  return {
    version, developerBuild, updateStatus, updateError, updateMessage, installedVersion, checking,
    stable, prerelease, revert, revertPrerelease, showModal, downloadPercent, installing,
    check, install, closeModal: () => setShowModal(false),
  }
}

export type Updates = ReturnType<typeof useUpdates>
