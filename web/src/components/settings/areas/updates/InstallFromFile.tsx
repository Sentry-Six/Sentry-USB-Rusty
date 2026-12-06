import { useEffect, useRef, useState, type DragEvent } from "react"
import { UploadFileIcon } from "@/components/icons"
import { Callout, RowButton, RowError, SettingRow } from "@/components/settings/rows/SettingsRows"
import { Facts } from "@/components/settings/areas/system/parts"
import { cn } from "@/lib/utils"
import { UpdateProgressModal } from "./UpdateProgressModal"
import { replyError, useFileInstall } from "./useFileInstall"

/** What `/api/system/update-file` says about an uploaded update file. */
export interface StagedFile {
  version: string
  developer_build: boolean
  built_at: string
  commit: string
  note: string
  installed_version: string
  newer_than_installed: boolean
}

const API = "/api/system/update-file"
const ROW = "install_file"

function builtAt(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
}

function Mono({ children, title }: { children: string; title?: string }) {
  return <span className="t-mono" title={title}>{children}</span>
}

/** "Install from a file": uploading an update .zip, then installing it. */
export function InstallFromFile() {
  const [staged, setStaged] = useState<StagedFile | null>(null)
  const [upload, setUpload] = useState<{ loaded: number; total: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const request = useRef<XMLHttpRequest | null>(null)
  const fileInstall = useFileInstall()

  useEffect(() => {
    let cancelled = false
    fetch(API)
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { staged?: StagedFile | null } | null) => { if (!cancelled && data?.staged) setStaged(data.staged) })
      .catch(() => {})
    return () => {
      cancelled = true
      request.current?.abort()
    }
  }, [])

  function send(file: File) {
    if (upload || busy) return
    setError(null)
    fileInstall.clearError()
    setUpload({ loaded: 0, total: file.size })
    const xhr = new XMLHttpRequest()
    request.current = xhr
    xhr.open("POST", API)
    xhr.setRequestHeader("Content-Type", "application/zip")
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) setUpload({ loaded: event.loaded, total: event.total })
    }
    xhr.onload = () => {
      request.current = null
      setUpload(null)
      let data: (StagedFile & { error?: string }) | null = null
      try {
        data = JSON.parse(xhr.responseText)
      } catch {
        /* A proxy's page */
      }
      if (xhr.status >= 200 && xhr.status < 300 && data?.version) setStaged(data)
      else setError(data?.error || `Upload failed (${xhr.status})`)
    }
    xhr.onerror = () => {
      request.current = null
      setUpload(null)
      setError("Connection lost. Retry the upload.")
    }
    xhr.onabort = () => {
      request.current = null
      setUpload(null)
    }
    xhr.send(file)
  }

  async function discard() {
    setBusy(true)
    setError(null)
    fileInstall.clearError()
    try {
      const response = await fetch(API, { method: "DELETE" })
      if (response.ok) setStaged(null)
      else setError(await replyError(response, "Couldn't discard the file."))
    } catch {
      setError("Couldn't discard the file.")
    } finally {
      setBusy(false)
    }
  }

  function onDrop(event: DragEvent) {
    event.preventDefault()
    setDragging(false)
    const file = event.dataTransfer.files[0]
    if (file && !staged) send(file)
  }

  const shownError = error ?? fileInstall.updateError
  const below = shownError ? <RowError>{shownError}</RowError> : undefined
  const percent = upload ? (upload.total ? Math.round((upload.loaded / upload.total) * 100) : 0) : 0

  return (
    <>
      {staged ? (
        <>
          <SettingRow id={ROW} label={staged.version} hint={staged.note || undefined}
            tags={staged.developer_build && (
              <span className="ml-[7px] rounded-md bg-amber-400/15 px-[7px] py-0.5 align-[1px] text-[11px] font-medium text-amber-300">developer build</span>
            )} />
          <SettingRow id={ROW} below={below}>
            <div className="flex flex-col gap-2.5">
              <Facts items={[
                ["Commit", <Mono title={staged.commit}>{staged.commit.slice(0, 12)}</Mono>],
                ["Built", builtAt(staged.built_at)],
                ["Installed", <Mono>{staged.installed_version}</Mono>],
              ]} />
              {!staged.newer_than_installed && <Callout tone="amber">Not newer than the installed version.</Callout>}
              <div className="flex flex-wrap items-center justify-end gap-2">
                <span className="t-xs mr-auto text-[11.5px]">Only install builds from someone you trust.</span>
                <RowButton disabled={busy || fileInstall.installing} onClick={() => { void discard() }}>Discard</RowButton>
                <RowButton kind="solid" disabled={busy || fileInstall.installing}
                  onClick={() => { setError(null); void fileInstall.install(staged.version, staged.installed_version) }}>
                  Install
                </RowButton>
              </div>
            </div>
          </SettingRow>
        </>
      ) : (
        <SettingRow id={ROW} below={below}>
          <div
            onDragOver={(event) => { event.preventDefault(); setDragging(true) }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
            className={cn("flex w-full items-center gap-3 rounded-[11px] border-[1.5px] border-dashed border-sky-400/35 bg-sky-400/[0.04] p-3",
              dragging && "border-sky-400/70 bg-sky-400/10")}>
            <span className="grid h-7 w-7 flex-none place-items-center rounded-[9px] bg-sky-400/15 text-sky-400">
              <UploadFileIcon className="h-4 w-4" />
            </span>
            <div className="min-w-0 flex-1">
              <b className="block text-[13px] font-semibold text-slate-200">Drop an update .zip</b>
              {upload && (
                <div className="mt-1.5 flex items-center gap-2">
                  <div role="progressbar" aria-label="Upload" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
                    className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-700/50">
                    <div className="h-full rounded-full bg-sky-400 transition-[width] duration-300" style={{ width: `${percent}%` }} />
                  </div>
                  <span className="t-xs text-[11px]">{percent}%</span>
                </div>
              )}
            </div>
            <RowButton disabled={!!upload} onClick={() => input.current?.click()}>Choose file</RowButton>
            <input ref={input} type="file" accept=".zip,application/zip" hidden aria-label="Update file"
              onChange={(event) => {
                const file = event.target.files?.[0]
                event.target.value = ""
                if (file) send(file)
              }} />
          </div>
        </SettingRow>
      )}
      <UpdateProgressModal updates={fileInstall.progress} />
    </>
  )
}
