import { DROPDOWN_SURFACE, DROPDOWN_TRIGGER, DROPDOWN_OPTION } from "@/components/ui/dropdownStyles"
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import {
  CachedIcon,
  DeleteIcon,
  DownloadIcon,
  ExpandMoreIcon,
  PlayArrowIcon,
  ProgressActivityIcon,
  SettingsRemoteIcon,
  UploadIcon,
} from "@/components/icons"
import { cn } from "@/lib/utils"
import { api } from "@/lib/api"
import { wsClient } from "@/lib/ws"
import {
  CLICK_GRACE_MS,
  clickPending,
  exportLabel,
  exportPercent,
  newAttemptId,
  shownBar,
  shownMessages,
  type ExportMessage,
} from "@/lib/driveExport"
import { EXPORT_FRAME, EXPORT_PATH, exportFrame } from "@/lib/exportFrame"
import { dispatchExport, getExportState, setExportRefresh, subscribeExport } from "@/lib/exportStore"
import {
  deleteAllDrives,
  triggerProcessNew,
  triggerReprocessAll,
  triggerSummonCheck,
  uploadDriveData,
} from "@/api/drives"

interface DrivesActionsBarProps {
  onChanged: () => void
}

export function DrivesActionsBar({ onChanged }: DrivesActionsBarProps) {
  const [processMenuOpen, setProcessMenuOpen] = useState(false)
  const [processing, setProcessing] = useState(false)
  const [backendProcessing, setBackendProcessing] = useState(false)
  const [importing, setImporting] = useState(false)
  // The export bar (see reduceExport), kept for the life of the page.
  const exportView = useSyncExternalStore(subscribeExport, getExportState)
  const statusRequest = useRef<AbortController | null>(null)
  const readAgain = useRef(false)
  const statusFailures = useRef(0)
  const mounted = useRef(true)
  // The id the link carries for the next click.
  const [nextAttempt, setNextAttempt] = useState(newAttemptId)
  const [deleting, setDeleting] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const menuRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  // Keep inline parent callbacks from restarting the status subscription.
  const onChangedRef = useRef(onChanged)
  useEffect(() => {
    onChangedRef.current = onChanged
  })

  // Jobs outlive the trigger request and may start elsewhere. WebSocket events
  // drive status, with visible-page polling as a dropped-event fallback.
  useEffect(() => {
    let mounted = true
    const check = () =>
      api
        .getDriveStatus()
        .then((s) => {
          if (mounted) setBackendProcessing(s.running)
        })
        .catch(() => {})
    check()
    const unsubProcess = wsClient.subscribe("drive_process", (data) => {
      if (!mounted) return
      const msg = data as { status: string }
      if (msg.status === "started" || msg.status === "progress") {
        setBackendProcessing(true)
      } else if (msg.status === "complete" || msg.status === "error") {
        setBackendProcessing(false)
        onChangedRef.current()
      }
    })
    const unsubSummon = wsClient.subscribe("summon_check", (data) => {
      if (!mounted) return
      if ((data as { status: string }).status === "complete") {
        setBackendProcessing(false)
        onChangedRef.current()
      }
    })
    const interval = setInterval(() => {
      if (!document.hidden) check()
    }, 5000)
    return () => {
      mounted = false
      clearInterval(interval)
      unsubProcess()
      unsubSummon()
    }
  }, [])

  // Reached from finished reads, which outlive the render that made them.
  const readStatusRef = useRef<() => void>(() => {})

  // export-status, read on open, every 5 s on a visible page, when the
  // WebSocket comes back and when an event asks for it, covers a page opened
  // mid-build, missed events and a build another client started. One read at
  // a time: a read asked for meanwhile runs when it ends. Each gives up after
  // 4 s; after 3 failures in a row the bar is dropped.
  const readExportStatus = useCallback(() => {
    if (statusRequest.current) {
      readAgain.current = true
      return
    }
    const request = new AbortController()
    statusRequest.current = request
    let timedOut = false
    const timeout = window.setTimeout(() => {
      timedOut = true
      request.abort()
    }, 4000)
    api
      .getDriveExportStatus(request.signal)
      .then((status) => {
        if (!mounted.current) return
        statusFailures.current = 0
        dispatchExport({ type: "status", status })
      })
      .catch(() => {
        // Aborted by a remount or unmount, not a failure of the Pi.
        if (!mounted.current || (request.signal.aborted && !timedOut)) return
        statusFailures.current += 1
        if (statusFailures.current >= 3) {
          statusFailures.current = 0
          dispatchExport({ type: "statusLost" })
        }
      })
      .finally(() => {
        window.clearTimeout(timeout)
        statusRequest.current = null
        if (readAgain.current && mounted.current) {
          readAgain.current = false
          readStatusRef.current()
        }
      })
  }, [])
  useEffect(() => {
    readStatusRef.current = readExportStatus
  }, [readExportStatus])

  useEffect(() => {
    mounted.current = true
    exportFrame()
    setExportRefresh(readExportStatus)
    readExportStatus()
    const unsub = wsClient.subscribe("drive_export", (raw) => {
      statusFailures.current = 0
      dispatchExport({ type: "message", message: raw as ExportMessage })
    })
    const offStatus = wsClient.onStatusChange((connected) => {
      if (connected) readExportStatus()
    })
    const poll = window.setInterval(() => {
      if (!document.hidden) readExportStatus()
    }, 5000)
    return () => {
      mounted.current = false
      setExportRefresh(null)
      window.clearInterval(poll)
      statusRequest.current?.abort()
      offStatus()
      unsub()
    }
  }, [readExportStatus])

  // A click the Pi has not answered: when its grace period ends, say so.
  // Monotonic time, and never earlier than the deadline, so an early or
  // clock-shifted timer cannot leave the click waiting for good.
  const pendingClick = clickPending(exportView) ? exportView.click : undefined
  useEffect(() => {
    if (!pendingClick) return
    const deadline = pendingClick.at + CLICK_GRACE_MS
    const timer = window.setTimeout(
      () => dispatchExport({ type: "tick", attempt: pendingClick.attempt, now: Math.max(performance.now(), deadline) }),
      Math.max(0, deadline - performance.now()),
    )
    return () => window.clearTimeout(timer)
  }, [pendingClick])

  const exportBar = shownBar(exportView)
  const exportMessages = shownMessages(exportView)

  useEffect(() => {
    if (!processMenuOpen) return
    const onDoc = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setProcessMenuOpen(false)
    }
    document.addEventListener("mousedown", onDoc)
    return () => document.removeEventListener("mousedown", onDoc)
  }, [processMenuOpen])

  const runProcess = async (mode: "new" | "all" | "summon") => {
    setProcessMenuOpen(false)
    setProcessing(true)
    setError(null)
    try {
      if (mode === "new") await triggerProcessNew()
      else if (mode === "summon") await triggerSummonCheck()
      else await triggerReprocessAll()
      // Reflect accepted asynchronous work immediately.
      setBackendProcessing(true)
      // Refresh results when the user returns.
      window.setTimeout(onChanged, 2000)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setProcessing(false)
    }
  }

  const runImport = async (file: File) => {
    setImporting(true)
    setError(null)
    try {
      await uploadDriveData(file)
      onChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setImporting(false)
      if (fileInputRef.current) fileInputRef.current.value = ""
    }
  }

  const runDelete = async () => {
    setDeleting(true)
    setError(null)
    try {
      await deleteAllDrives()
      setConfirmingDelete(false)
      onChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setDeleting(false)
    }
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <div ref={menuRef} className="relative" onKeyDown={event => { if (event.key === "Escape" && processMenuOpen) { event.stopPropagation(); setProcessMenuOpen(false); event.currentTarget.querySelector("button")?.focus() } }}>
          <button
            type="button"
            disabled={processing || backendProcessing}
            aria-expanded={processMenuOpen}
            onClick={() => setProcessMenuOpen((o) => !o)}
            className={DROPDOWN_TRIGGER}
          >
            {processing || backendProcessing ? (
              <ProgressActivityIcon className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <CachedIcon className="h-3.5 w-3.5" />
            )}
            {processing || backendProcessing ? "Processing" : "Process"}
            {!(processing || backendProcessing) && (
              <ExpandMoreIcon className="h-3 w-3" />
            )}
          </button>
          {processMenuOpen && !(processing || backendProcessing) && (
            <div className={`absolute right-0 z-50 mt-1 w-60 p-1.5 ${DROPDOWN_SURFACE}`}>
              <MenuItem
                icon={<PlayArrowIcon className="h-3.5 w-3.5 text-emerald-400" />}
                title="Process new drives"
                hint="Extract GPS from unprocessed clips"
                onClick={() => runProcess("new")}
              />
              <MenuItem
                icon={<CachedIcon className="h-3.5 w-3.5 text-amber-400" />}
                title="Reprocess all drives"
                hint="Re-extract every existing clip on disk"
                onClick={() => runProcess("all")}
              />
              <MenuItem
                icon={<SettingsRemoteIcon className="h-3.5 w-3.5 text-violet-400" />}
                title="Scan for Summon drives"
                hint="Re-read slow clips for summon evidence"
                onClick={() => runProcess("summon")}
              />
            </div>
          )}
        </div>

        {exportBar ? (
          // One build at a time on the Pi (a second request gets 409).
          <span
            aria-disabled="true"
            className="inline-flex cursor-not-allowed items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-1.5 text-xs font-medium text-slate-500 opacity-50"
          >
            <ProgressActivityIcon className="h-3.5 w-3.5 animate-spin" /> Exporting…
          </span>
        ) : (
          <a
            href={`${EXPORT_PATH}?attempt=${nextAttempt}`}
            // Opened in a hidden frame: the file arrives as an attachment, and
            // a refusal or error body is never saved as drive-data.json.
            target={EXPORT_FRAME}
            onClick={(e) => {
              // A click in flight or a build running: the button is about to
              // grey out; a second activation must not start another request.
              if (shownBar(getExportState())) {
                e.preventDefault()
                return
              }
              const href = e.currentTarget.href
              const frame = exportFrame()
              statusFailures.current = 0
              const record = () => {
                dispatchExport({ type: "click", attempt: nextAttempt, now: performance.now() })
                setNextAttempt(newAttemptId())
              }
              if (e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && frame.contentWindow) {
                // The page loads it in the frame itself; replace() keeps
                // repeated downloads out of the page's history.
                e.preventDefault()
                frame.contentWindow.location.replace(href)
                record()
              } else {
                // A new tab or window: the browser follows the link first.
                window.setTimeout(record, 0)
              }
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.06]"
          >
            <DownloadIcon className="h-3.5 w-3.5" /> Export
          </a>
        )}

        <button
          type="button"
          disabled={importing}
          onClick={() => fileInputRef.current?.click()}
          className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.06] disabled:opacity-50"
        >
          {importing ? (
            <ProgressActivityIcon className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <UploadIcon className="h-3.5 w-3.5" />
          )}
          {importing ? "Importing…" : "Import"}
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) runImport(f)
          }}
        />

        <button
          type="button"
          disabled={processing || importing || deleting}
          onClick={() => setConfirmingDelete(true)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-200 transition-colors hover:bg-rose-500/20 disabled:opacity-50"
        >
          <DeleteIcon className="h-3.5 w-3.5" /> Delete all
        </button>
      </div>

      {exportBar && (
        // Full width: as a flex item of the page header it would otherwise
        // join the button row whenever its text is short.
        <div className="flex basis-full items-center gap-2 text-xs text-slate-300">
          <ProgressActivityIcon className="h-3.5 w-3.5 animate-spin text-emerald-400" />
          <span className="tabular-nums">{exportLabel(exportBar)}</span>
          <div
            role="progressbar"
            aria-label="Drive data export"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={exportBar.total > 0 || exportBar.routesDone ? exportPercent(exportBar) : undefined}
            className="relative h-1 w-40 overflow-hidden rounded-full bg-white/10"
          >
            <div
              className="h-full rounded-full bg-emerald-400 transition-[width] duration-300"
              style={{ width: exportBar.total > 0 || exportBar.routesDone ? `${exportPercent(exportBar)}%` : "6%" }}
            />
          </div>
          {exportBar.total > 0 && (
            <span className="tabular-nums text-slate-400">{exportPercent(exportBar)}%</span>
          )}
        </div>
      )}

      {exportMessages.notice && <p role="status" className="basis-full text-xs text-amber-300">{exportMessages.notice}</p>}
      {exportMessages.error && <p role="alert" className="basis-full text-xs text-rose-300">{exportMessages.error}</p>}

      {error && (
        <p className="basis-full text-xs text-rose-300">
          {error}
        </p>
      )}

      {confirmingDelete && (
        <div className="fixed inset-0 z-[2000] flex items-center justify-center bg-black/60 backdrop-blur-sm">
          <div className="w-full max-w-sm rounded-2xl border border-white/10 bg-slate-950 p-6 shadow-2xl">
            <h3 className="text-base font-semibold text-slate-100">Delete all drives?</h3>
            <p className="mt-2 text-xs leading-relaxed text-slate-400">
              This permanently removes every route, processed file record, and drive tag from the database. The action cannot be undone.
            </p>
            <p className="mt-2 text-[11px] text-slate-500">
              Tip: export your data first if you want a backup.
            </p>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setConfirmingDelete(false)}
                className="rounded-lg border border-white/10 bg-white/[0.03] px-4 py-1.5 text-xs font-medium text-slate-300 hover:bg-white/[0.06] disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={runDelete}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-medium text-white transition-colors disabled:opacity-50",
                  "bg-rose-600 hover:bg-rose-500",
                )}
              >
                {deleting ? (
                  <ProgressActivityIcon className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <DeleteIcon className="h-3.5 w-3.5" />
                )}
                {deleting ? "Deleting…" : "Delete everything"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

interface MenuItemProps {
  icon: React.ReactNode
  title: string
  hint: string
  onClick: () => void
}

function MenuItem({ icon, title, hint, onClick }: MenuItemProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`${DROPDOWN_OPTION} w-full items-start`}
    >
      <span className="mt-0.5">{icon}</span>
      <span>
        <span className="block font-medium">{title}</span>
        <span className="block text-[10px] text-slate-500">{hint}</span>
      </span>
    </button>
  )
}
