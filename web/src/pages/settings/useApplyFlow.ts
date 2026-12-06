import { useCallback, useEffect, useState } from "react"
import { applySetup, preflightSetup } from "@/lib/setup/apply"
import { buildConfigBody } from "@/lib/setup/requestBody"
import { useSetupMonitor } from "@/lib/setup/useSetupMonitor"
import { configDraft } from "@/lib/settings/configDraft"

const UNREADABLE = "Couldn't load settings."

/**
 * Reviewing and applying the staged changes: the checks before the review
 * dialog opens, the dialog's actions, and the setup run that follows.
 */
export function useApplyFlow() {
  const monitor = useSetupMonitor()
  const { markApplying, markRunning, reset } = monitor
  const [open, setOpen] = useState(false)
  /** Reading the Pi, asking it about free space, or saving. */
  const [busy, setBusy] = useState(false)
  /** The Pi's free-space rejection for the draft as it stands. */
  const [spaceRejection, setSpaceRejection] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** Saved changes are waiting for the Pi's next restart. */
  const [restartPending, setRestartPending] = useState(false)

  useEffect(() => {
    let cancelled = false
    fetch("/api/setup/status", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((status) => { if (!cancelled && status?.apply_on_restart === true) setRestartPending(true) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  /**
   * Brings the draft up to date with the Pi, then asks it whether the
   * drive sizes fit. False when the Pi could not be read.
   */
  const check = useCallback(async (): Promise<boolean> => {
    setBusy(true)
    setError(null)
    try {
      if (!await configDraft.load()) {
        setError(UNREADABLE)
        return false
      }
      const { errors } = configDraft.review()
      setSpaceRejection(errors.length ? null : await preflightSetup(buildConfigBody(configDraft.getState().draft)))
      return true
    } finally {
      setBusy(false)
    }
  }, [])

  /** "Review & apply". The dialog opens once the checks are back. */
  const review = useCallback(async () => {
    if (await check()) setOpen(true)
  }, [check])

  const close = useCallback(() => {
    setOpen(false)
    setError(null)
  }, [])

  /** "Skip Data-Affecting Changes": un-stage them, then review what is left. */
  const skipDestructive = useCallback(async () => {
    configDraft.skipDestructive()
    if (configDraft.pending().length === 0) {
      close()
      return
    }
    await check()
  }, [check, close])

  const run = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      // What is sent is the whole config, so it is read once more first.
      if (!await configDraft.load()) {
        setError(UNREADABLE)
        return
      }
      // A setting saved elsewhere since the review may have made it invalid.
      if (configDraft.review().errors.length) return
      const outcome = await applySetup(configDraft.getState().draft, markApplying)
      if (outcome.status === "started") {
        markRunning()
        configDraft.markApplied()
        setRestartPending(false)
        setOpen(false)
        setSpaceRejection(null)
        return
      }
      reset()
      if (outcome.status === "space") setSpaceRejection(outcome.message)
      else if (outcome.status === "error") setError(outcome.message)
    } finally {
      setBusy(false)
    }
  }, [markApplying, markRunning, reset])

  /** "Apply at next restart": saved now, applied when the Pi next starts. */
  const applyLater = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      if (!await configDraft.load()) {
        setError(UNREADABLE)
        return
      }
      if (configDraft.review().errors.length) return
      const outcome = await applySetup(configDraft.getState().draft, undefined, "restart")
      if (outcome.status === "pending") {
        configDraft.markApplied()
        setRestartPending(true)
        setOpen(false)
        setSpaceRejection(null)
        return
      }
      if (outcome.status === "space") setSpaceRejection(outcome.message)
      else if (outcome.status === "error") setError(outcome.message)
    } finally {
      setBusy(false)
    }
  }, [])

  /** After a failed run: start it again. The config is already on the Pi. */
  const retry = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const outcome = await applySetup(configDraft.getState().draft, markApplying)
      if (outcome.status === "started") {
        markRunning()
        return
      }
      reset()
      if (outcome.status !== "pending") setError(outcome.message)
    } finally {
      setBusy(false)
    }
  }, [markApplying, markRunning, reset])

  /**
   * Starts a setup run with nothing staged, for settings that are already
   * on the Pi but not applied (after a config restore). Anything staged is
   * applied with it, as the whole draft is sent.
   */
  const runNow = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      if (!await configDraft.load()) {
        setError(UNREADABLE)
        return
      }
      if (configDraft.review().errors.length) {
        // Something staged cannot be applied as it stands: the review says what.
        setOpen(true)
        return
      }
      const outcome = await applySetup(configDraft.getState().draft, markApplying)
      if (outcome.status === "started") {
        markRunning()
        configDraft.markApplied()
        setRestartPending(false)
        return
      }
      reset()
      if (outcome.status !== "pending") setError(outcome.message)
    } finally {
      setBusy(false)
    }
  }, [markApplying, markRunning, reset])

  /** The run is over (or was sent back): the Pi's settings are read again. */
  const finish = useCallback(() => {
    reset()
    void configDraft.load()
  }, [reset])

  const dismissError = useCallback(() => setError(null), [])

  return {
    open, busy, spaceRejection, error, restartPending,
    review, close, skipDestructive, apply: run, applyLater, runNow, retry, finish, dismissError,
    phase: monitor.phase, setupMessage: monitor.setupMessage, deviceIp: monitor.deviceIp,
  }
}
