import { useEffect, useRef, useState } from "react"
import { ProgressActivityIcon } from "@/components/icons"
import { Callout, RowButton, RowError, SettingRow, SettingsGroup } from "@/components/settings/rows/SettingsRows"
import { RowSegmented } from "@/components/settings/rows/RowControls"
import { configDraft, useConfigDraft, usePref } from "@/lib/settings/configDraft"
import { parseConfFile } from "@/lib/setup/confFile"
import { downloadConfFile } from "./confFile"
import { SubItem } from "./parts"

// Config backups on the Pi (the old Config Backup card), plus the setup
// wizard's "Import existing config" and backup-file upload, and the
// sentryusb.conf download.

interface BackupEntry {
  date: string
  timestamp: string
  location: string
  size: number
  filename: string
}

/** What a restore would put back: a backup on the Pi, or a file from this computer. */
type RestoreSource =
  | { kind: "list"; backup: BackupEntry }
  | { kind: "file"; text: string; date: string; timestamp?: string }

const INLINE_CAP = 5

/** Settings an imported file may not change: the root size is fixed at first setup. */
const NOT_IMPORTED = new Set(["INCREASE_ROOT_SIZE"])

function longDate(timestamp: string): string {
  return new Date(timestamp).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" })
}

export function BackupRestore({ version, hostname, onRunSetup, setupBusy = false }: {
  version: string | null
  hostname: string | null
  /** Starts a setup run, which applies the restored settings. */
  onRunSetup?: () => void
  setupBusy?: boolean
}) {
  const location = usePref("backup_location")
  const { status: storeStatus, stageMany } = useConfigDraft()
  const ready = storeStatus === "ready"
  const [backups, setBackups] = useState<BackupEntry[]>([])
  const [loaded, setLoaded] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const [backupState, setBackupState] = useState<"idle" | "loading" | "success" | "error">("idle")
  const [restoreState, setRestoreState] = useState<"idle" | "confirm" | "restoring" | "success" | "error">("idle")
  const [source, setSource] = useState<RestoreSource | null>(null)
  const [restoreResult, setRestoreResult] = useState<{ date: string; hostname: string } | null>(null)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [imported, setImported] = useState<{ fileName: string; count: number } | null>(null)
  const [exportError, setExportError] = useState<string | null>(null)
  const confInput = useRef<HTMLInputElement>(null)
  const backupInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let active = true
    fetch("/api/system/backups")
      .then((response) => response.json())
      .then((data: unknown) => { if (active) setBackups(Array.isArray(data) ? data : []) })
      .catch(() => {})
      .finally(() => { if (active) setLoaded(true) })
    return () => { active = false }
  }, [])

  async function backupNow() {
    setBackupState("loading")
    try {
      const response = await fetch("/api/system/backup?force=1", { method: "POST" })
      if (!response.ok) throw new Error("Backup failed")
      try {
        const list: unknown = await fetch("/api/system/backups").then((reply) => reply.json())
        setBackups(Array.isArray(list) ? list : [])
      } catch {
        /* ignore */
      }
      setBackupState("success")
    } catch {
      setBackupState("error")
    }
    setTimeout(() => setBackupState("idle"), 3000)
  }

  function clearRestore() {
    setRestoreState("idle")
    setSource(null)
    setRestoreResult(null)
  }

  function askRestore(next: RestoreSource) {
    setUploadError(null)
    setImported(null)
    setSource(next)
    setRestoreState("confirm")
  }

  async function restore() {
    if (!source) return
    setRestoreState("restoring")
    try {
      let body: string
      if (source.kind === "list") {
        const backupRes = await fetch(`/api/system/backup/${source.backup.date}`)
        if (!backupRes.ok) throw new Error("Failed to fetch backup")
        body = JSON.stringify(await backupRes.json())
      } else {
        body = source.text
      }
      const restoreRes = await fetch("/api/system/restore", { method: "POST", headers: { "Content-Type": "application/json" }, body })
      if (!restoreRes.ok) throw new Error("Restore failed")
      const result = await restoreRes.json()
      setRestoreResult({ date: result.date || (source.kind === "file" ? source.date : source.backup.date), hostname: result.hostname })
      setRestoreState("success")
      // The Pi's settings and preferences are now the backup's.
      void configDraft.load()
    } catch {
      if (source.kind === "file") {
        setUploadError("Failed to restore from uploaded backup")
        clearRestore()
        return
      }
      setRestoreState("error")
      setTimeout(clearRestore, 3000)
    }
  }

  async function pickBackupFile(file: File) {
    if (backupInput.current) backupInput.current.value = ""
    setUploadError(null)
    setImported(null)
    if (!file.name.endsWith(".json")) {
      setUploadError("Please select a .json backup file")
      return
    }
    const text = await file.text()
    let backupData: Record<string, unknown>
    try {
      backupData = JSON.parse(text)
    } catch {
      setUploadError("File is not valid JSON")
      return
    }
    if (!backupData.version || !backupData.config) {
      setUploadError("Invalid backup file — missing version or config data")
      return
    }
    const timestamp = typeof backupData.timestamp === "string" && !isNaN(Date.parse(backupData.timestamp)) ? backupData.timestamp : undefined
    askRestore({ kind: "file", text, date: (backupData.date as string) || "uploaded file", timestamp })
  }

  function pickConfFile(file: File) {
    if (confInput.current) confInput.current.value = ""
    if (!file.name.endsWith(".conf")) return
    const reader = new FileReader()
    reader.onload = (event) => {
      const text = event.target?.result as string
      if (!text) return
      const parsed = parseConfFile(text)
      // Staged, not saved: the changes wait in the pending bar for review.
      const changes = Object.fromEntries(Object.entries(parsed).filter(([key]) => !key.startsWith("_") && !NOT_IMPORTED.has(key)))
      stageMany(changes)
      setUploadError(null)
      clearRestore()
      setImported({ fileName: file.name, count: Object.keys(parsed).length })
    }
    reader.readAsText(file)
  }

  async function download() {
    setExportError(null)
    try {
      await downloadConfFile(version, hostname)
    } catch {
      setExportError("Could not export configuration. Please try again.")
    }
  }

  const visible = showAll ? backups : backups.slice(0, INLINE_CAP)
  const hidden = backups.length - INLINE_CAP
  const restoring = restoreState === "restoring"
  const confirmDate = source?.kind === "list" ? longDate(source.backup.timestamp)
    : source?.timestamp ? longDate(source.timestamp) : source?.date

  const restoreFeedback = restoreState === "confirm" && source ? (
    <Callout tone="amber" title="Confirm Restore">
      This will overwrite your current configuration with the backup from{" "}
      <span className="text-slate-200">{confirmDate}</span>. SSH keys, BLE pairing, and notification credentials will
      also be restored. You will need to run setup afterward to apply changes.
      <div className="mt-2.5 flex gap-2">
        <RowButton onClick={clearRestore}>Cancel</RowButton>
        <RowButton kind="primary" onClick={() => { void restore() }}>Restore Config</RowButton>
      </div>
    </Callout>
  ) : restoreState === "success" && restoreResult ? (
    <Callout tone="green" title="Config Restored">
      Backup from {restoreResult.date} has been restored{restoreResult.hostname ? ` (${restoreResult.hostname})` : ""}.
      Run setup to apply the restored configuration.
      <div className="mt-2.5 flex gap-2">
        {onRunSetup && (
          <RowButton kind="primary" disabled={setupBusy} onClick={() => { clearRestore(); onRunSetup() }}>Run setup now</RowButton>
        )}
        <RowButton onClick={clearRestore}>Done</RowButton>
      </div>
    </Callout>
  ) : restoreState === "error" ? (
    <RowError>Restore failed. Please try again.</RowError>
  ) : restoring && source?.kind === "file" ? (
    <p role="status" className="flex items-center gap-1.5 text-xs text-slate-400">
      <ProgressActivityIcon className="h-3.5 w-3.5 animate-spin" /> Restoring...
    </p>
  ) : null

  return (
    <SettingsGroup title="Backup & restore">
      <SettingRow settingKey="backup_location" label="Keep backups on">
        <RowSegmented label="Keep backups on" value={location.value === "ssd" ? "ssd" : "archive"} disabled={!location.ready}
          onChange={(next) => { void location.set(next) }}
          options={[{ value: "archive", label: "Archive Server" }, { value: "ssd", label: "Local SSD" }]} />
      </SettingRow>

      <SettingRow id="backups" below={restoreFeedback}>
        {loaded && backups.length === 0 ? (
          <p className="py-1 text-center text-xs text-slate-500">No backups yet. Backups are created automatically after each archive.</p>
        ) : (
          <div className="flex w-full flex-col gap-1.5">
            {visible.map((backup) => (
              <SubItem key={backup.date} title={longDate(backup.timestamp)}
                detail={<>
                  {new Date(backup.timestamp).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}
                  {" · "}{backup.location === "archive" ? "Archive server" : "Local SSD"}
                  {" · "}{(backup.size / 1024).toFixed(1)} KB
                </>}>
                {restoring && source?.kind === "list" && source.backup.date === backup.date
                  ? <ProgressActivityIcon className="h-4 w-4 animate-spin text-blue-400" />
                  : <RowButton disabled={restoring} onClick={() => askRestore({ kind: "list", backup })}>Restore</RowButton>}
              </SubItem>
            ))}
          </div>
        )}
      </SettingRow>

      <SettingRow id="backup-actions"
        below={(imported || uploadError || exportError) && (
          <div className="flex flex-col gap-2">
            {imported && (
              <Callout tone="green" title="Config imported">
                {imported.fileName} — {imported.count} setting{imported.count !== 1 ? "s" : ""} loaded
              </Callout>
            )}
            {uploadError && <RowError>{uploadError}</RowError>}
            {exportError && <RowError>{exportError}</RowError>}
          </div>
        )}>
        <div className="flex flex-wrap gap-2">
          <RowButton kind="primary" onClick={() => { void backupNow() }} disabled={backupState === "loading"}>
            {backupState === "loading" ? "Backing up..." : backupState === "success" ? "Done!" : backupState === "error" ? "Failed" : "Backup Now"}
          </RowButton>
          {hidden > 0 && (
            <RowButton onClick={() => setShowAll((value) => !value)}>{showAll ? "Show less" : `Show all (${backups.length})`}</RowButton>
          )}
          <RowButton disabled={!ready} onClick={() => confInput.current?.click()}>Import .conf</RowButton>
          <RowButton disabled={restoring} onClick={() => backupInput.current?.click()}>Restore from file</RowButton>
          <RowButton onClick={() => { void download() }}>Download sentryusb.conf</RowButton>
        </div>
        <input ref={confInput} type="file" accept=".conf" className="hidden" aria-hidden tabIndex={-1}
          onChange={(event) => { const file = event.target.files?.[0]; if (file) pickConfFile(file) }} />
        <input ref={backupInput} type="file" accept=".json" className="hidden" aria-hidden tabIndex={-1}
          onChange={(event) => { const file = event.target.files?.[0]; if (file) void pickBackupFile(file) }} />
      </SettingRow>
    </SettingsGroup>
  )
}
