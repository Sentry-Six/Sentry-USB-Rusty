import { useEffect, useState, type ReactNode } from "react"
import {
  ArchiveIcon,
  CancelIcon,
  CheckCircleIcon,
  HardDriveIcon,
  ProgressActivityIcon,
  SaveIcon,
  WarningIcon,
} from "@/components/icons"
import type { StepProps } from "../SetupWizard"
import { SecretInput } from "../SecretInput"
import { NasSSHKey } from "../NasSSHKey"
import { rsyncSshPortError } from "../rsyncPort"
import { cn } from "@/lib/utils"

const archiveSystems = [
  { id: "cifs", label: "CIFS / SMB", desc: "Windows/Mac file sharing" },
  { id: "rsync", label: "rsync", desc: "SSH-based file sync" },
  { id: "rclone", label: "rclone", desc: "Cloud storage (Google Drive, S3, etc.)" },
  { id: "nfs", label: "NFS", desc: "Network File System" },
  { id: "none", label: "None", desc: "No archiving, local storage only" },
]

/** One folder the NAS shares, as returned by /api/setup/find-shares. */
type FoundShare = {
  path: string
  /** Who the NAS shares it with, as the NAS reports it. */
  clients: string
  /** null when the Pi could not tell whether the list includes it. */
  allowed: boolean | null
}

type ShareSearch = {
  /** The server and NFS version that were asked; results for another
   *  address or version are stale. */
  server: string
  version: string
  shares: FoundShare[]
  piAddress: string | null
  error: string | null
}

function Field({
  label,
  field,
  type = "text",
  placeholder,
  data,
  onChange,
  hint,
  error,
  errorText,
  action,
}: {
  label: string
  field: string
  type?: string
  placeholder?: string
  data: StepProps["data"]
  onChange: StepProps["onChange"]
  hint?: string
  error?: boolean
  /** Shown in place of `hint`, in red. Also marks the input as invalid. */
  errorText?: string | null
  /** A control shown to the right of the input. */
  action?: ReactNode
}) {
  const invalid = error || !!errorText
  const inputCls = cn(
    "w-full rounded-lg border bg-white/5 px-3 py-2 text-sm text-slate-100 placeholder-slate-600 outline-none transition focus:ring-1",
    invalid
      ? "border-red-500/50 focus:border-red-500/50 focus:ring-red-500/25"
      : "border-white/10 focus:border-blue-500/50 focus:ring-blue-500/25"
  )
  return (
    <div>
      <label className="mb-1 block text-sm font-medium text-slate-300">
        {label}
      </label>
      {type === "password" ? (
        <SecretInput
          value={data[field] ?? ""}
          onChange={(v) => onChange(field, v)}
          placeholder={placeholder}
          className={cn(inputCls, "pr-8")}
        />
      ) : action ? (
        <div className="flex gap-2">
          <input
            type={type}
            value={data[field] ?? ""}
            onChange={(e) => onChange(field, e.target.value)}
            placeholder={placeholder}
            className={cn(inputCls, "min-w-0 flex-1")}
          />
          {action}
        </div>
      ) : (
        <input
          type={type}
          value={data[field] ?? ""}
          onChange={(e) => onChange(field, e.target.value)}
          placeholder={placeholder}
          className={inputCls}
        />
      )}
      {errorText ? (
        <p className="mt-1 text-xs text-red-400">{errorText}</p>
      ) : (
        hint && <p className="mt-1 text-xs text-slate-600">{hint}</p>
      )}
    </div>
  )
}

export function ArchiveStep({ data, onChange }: StepProps) {
  const system = data.ARCHIVE_SYSTEM ?? "cifs"
  const [testing, setTesting] = useState(false)
  const [testStage, setTestStage] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<{ success: boolean; error?: string } | null>(null)
  const [finding, setFinding] = useState(false)
  const [shareSearch, setShareSearch] = useState<ShareSearch | null>(null)
  // Lifted to ArchiveStep so the displayed key survives switching between
  // archive systems (CIFS ↔ rsync) — the file on disk persists either way,
  // this just keeps the visible state sticky across the conditional render.
  const [pubKey, setPubKey] = useState<string | null>(null)

  // Backend broadcasts `archive_test_status` for the long-running stages of
  // Test Connection — specifically the on-demand `apt-get install` of
  // nfs-common / cifs-utils when the userspace mount helper is missing.
  // Without this, the button just sits on "Testing..." for up to 4 minutes
  // (apt can wait on the dpkg frontend lock if setup is concurrently
  // running) with no indication of what's actually happening. Find shares
  // installs nfs-common the same way, so it listens too.
  const busy = testing || finding
  useEffect(() => {
    if (!busy) return
    let ws: WebSocket | null = null
    let cancelled = false
    try {
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:"
      ws = new WebSocket(`${protocol}//${window.location.host}/api/ws`)
      ws.onmessage = (event) => {
        if (cancelled) return
        try {
          const msg = JSON.parse(event.data)
          if (msg.type !== "archive_test_status") return
          const d = msg.data ?? {}
          if (d.stage === "installing") {
            setTestStage(`Installing ${d.package ?? "package"}...`)
          } else if (d.stage === "testing") {
            setTestStage("Probing mount...")
          }
        } catch { /* ignore */ }
      }
    } catch { /* ws unavailable — button stays on "Testing..." */ }
    return () => { cancelled = true; ws?.close() }
  }, [busy])

  const portError = system === "rsync" ? rsyncSshPortError(data.RSYNC_SSH_PORT) : null

  function req(field: string, systems: string[]): boolean {
    return systems.includes(system) && !data[field]?.trim()
  }

  function canTest(): boolean {
    if (system === "none") return false
    if (system === "cifs") return !!(data.ARCHIVE_SERVER?.trim() && data.SHARE_NAME?.trim() && data.SHARE_USER?.trim() && data.SHARE_PASSWORD?.trim())
    // A bad port would make the backend reject the probe with a 400, so
    // don't let the user fire it off in the first place.
    if (system === "rsync") return !portError && !!(data.RSYNC_SERVER?.trim() && data.RSYNC_USER?.trim() && data.RSYNC_PATH?.trim())
    if (system === "rclone") return !!(data.RCLONE_DRIVE?.trim() && data.RCLONE_PATH?.trim())
    if (system === "nfs") return !!(data.ARCHIVE_SERVER?.trim() && data.SHARE_NAME?.trim())
    return false
  }

  async function handleTest() {
    setTesting(true)
    setTestStage(null)
    setTestResult(null)
    try {
      const res = await fetch("/api/setup/test-archive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      })
      const result = await res.json()
      setTestResult(result)
    } catch {
      setTestResult({ success: false, error: "Unable to connect to device" })
    }
    setTesting(false)
    setTestStage(null)
  }

  const nfsServer = data.ARCHIVE_SERVER?.trim() ?? ""
  // Unset means 3, which is what every install used before the choice existed.
  const nfsVersion = data.NFS_VERSION?.trim() || "3"

  async function handleFindShares() {
    const server = nfsServer
    const version = nfsVersion
    setFinding(true)
    setTestStage(null)
    setShareSearch(null)
    let found: ShareSearch
    try {
      // Only the server and version are needed; the other fields stay in
      // the browser.
      const res = await fetch("/api/setup/find-shares", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ARCHIVE_SYSTEM: "nfs", ARCHIVE_SERVER: server, NFS_VERSION: version }),
      })
      const result = await res.json()
      found = {
        server,
        version,
        shares: Array.isArray(result.shares) ? result.shares : [],
        piAddress: result.pi_address ?? null,
        error: result.error ?? (res.ok ? null : "Couldn't get the list of shares from your NAS"),
      }
    } catch {
      found = { server, version, shares: [], piAddress: null, error: "Unable to connect to device" }
    }
    setShareSearch(found)
    setFinding(false)
    setTestStage(null)
  }

  // A list from one NAS says nothing about another, and share paths differ
  // between NFS versions, so hide it once the server address or the version
  // changes.
  const shareList = shareSearch && shareSearch.server === nfsServer && shareSearch.version === nfsVersion
    ? shareSearch
    : null
  const noneShared = !!shareList && !shareList.error && shareList.shares.every((s) => s.allowed === false)

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-2">
        <ArchiveIcon className="h-4 w-4 text-blue-400" />
        <h3 className="text-sm font-semibold uppercase tracking-wider text-slate-400">
          Archive System
        </h3>
      </div>

      <p className="text-xs text-slate-500">
        Choose how recorded clips are automatically backed up when you connect
        to WiFi.
      </p>

      {/* System selector */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {archiveSystems.map((s) => (
          <button
            key={s.id}
            onClick={() => { onChange("ARCHIVE_SYSTEM", s.id); setTestResult(null) }}
            className={cn(
              "rounded-lg border p-3 text-left transition-colors",
              system === s.id
                ? "border-blue-500/40 bg-blue-500/10"
                : "border-white/5 bg-white/[0.02] hover:border-white/10 hover:bg-white/[0.04]"
            )}
          >
            <p
              className={cn(
                "text-sm font-medium",
                system === s.id ? "text-blue-400" : "text-slate-300"
              )}
            >
              {s.label}
            </p>
            <p className="mt-0.5 text-xs text-slate-600">{s.desc}</p>
          </button>
        ))}
      </div>

      {/* Dynamic fields per archive system */}
      {system === "cifs" && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Archive Server" field="ARCHIVE_SERVER" placeholder="hostname or IP" data={data} onChange={onChange} error={req("ARCHIVE_SERVER", ["cifs"])} />
          <Field label="Share Name" field="SHARE_NAME" placeholder="TeslaCam" data={data} onChange={onChange} hint="The SMB share name only (e.g. TeslaCam), not a full path like /mnt/user/TeslaCam" error={req("SHARE_NAME", ["cifs"])} />
          <Field label="Username" field="SHARE_USER" placeholder="username" data={data} onChange={onChange} error={req("SHARE_USER", ["cifs"])} />
          <Field label="Password" field="SHARE_PASSWORD" type="password" placeholder="password" data={data} onChange={onChange} error={req("SHARE_PASSWORD", ["cifs"])} />
          <Field label="Domain" field="SHARE_DOMAIN" placeholder="optional" data={data} onChange={onChange} hint="Usually not needed" />
          <Field label="CIFS Version" field="CIFS_VERSION" placeholder="3.0" data={data} onChange={onChange} hint="Usually not needed" />
          <label className="flex items-start gap-2 sm:col-span-2">
            <input
              type="checkbox"
              checked={["true", "yes", "1", "on"].includes((data.CIFS_NOSERVERINO ?? "").trim().toLowerCase())}
              onChange={(e) => { onChange("CIFS_NOSERVERINO", e.target.checked ? "true" : "false"); setTestResult(null) }}
              className="mt-0.5 h-4 w-4 rounded border-white/20 bg-white/5 accent-blue-500"
            />
            <span>
              <span className="block text-sm text-slate-300">Unraid SMB compatibility</span>
              <span className="block text-xs text-slate-500">Enable for Unraid shares reporting “Stale file handle”. Off by default; limits hard-link detection.</span>
            </span>
          </label>
        </div>
      )}

      {system === "rsync" && (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Server" field="RSYNC_SERVER" placeholder="hostname or IP" data={data} onChange={onChange} error={req("RSYNC_SERVER", ["rsync"])} />
            <Field label="Username" field="RSYNC_USER" placeholder="username" data={data} onChange={onChange} error={req("RSYNC_USER", ["rsync"])} />
            <Field label="Remote Path" field="RSYNC_PATH" placeholder="/path/on/server" data={data} onChange={onChange} error={req("RSYNC_PATH", ["rsync"])} />
            <Field
              label="SSH Port"
              field="RSYNC_SSH_PORT"
              placeholder="22"
              data={data}
              onChange={onChange}
              hint="Only if your server uses a port other than 22"
              errorText={portError}
            />
          </div>
          {/* Only hand over a valid port, or the instructions there would
              show a command with the user's typo in it. */}
          <NasSSHKey
            pubKey={pubKey}
            setPubKey={setPubKey}
            sshPort={portError ? null : data.RSYNC_SSH_PORT?.trim() || null}
          />
        </>
      )}

      {system === "rclone" && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Remote Name" field="RCLONE_DRIVE" placeholder="remotename" data={data} onChange={onChange} error={req("RCLONE_DRIVE", ["rclone"])} />
          <Field label="Remote Path" field="RCLONE_PATH" placeholder="remotepath" data={data} onChange={onChange} error={req("RCLONE_PATH", ["rclone"])} />
          <Field label="Archive Server" field="ARCHIVE_SERVER" placeholder="8.8.8.8" data={data} onChange={onChange} hint="For connectivity checks" />
        </div>
      )}

      {system === "nfs" && (
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
            <Field label="NFS Server" field="ARCHIVE_SERVER" placeholder="hostname or IP" data={data} onChange={onChange} error={req("ARCHIVE_SERVER", ["nfs"])} />
            <div>
              <span className="mb-1 block text-sm font-medium text-slate-300">NFS Version</span>
              <div className="inline-flex gap-1 rounded-lg border border-white/5 bg-white/[0.02] p-1" role="group" aria-label="NFS Version">
                {["3", "4.1"].map((version) => (
                  <button
                    key={version}
                    type="button"
                    aria-pressed={nfsVersion === version}
                    onClick={() => { onChange("NFS_VERSION", version); setTestResult(null); setShareSearch(null) }}
                    className={cn(
                      "min-w-12 rounded-md border px-3 py-1 text-sm font-medium transition-colors",
                      nfsVersion === version
                        ? "border-blue-500/40 bg-blue-500/10 text-blue-400"
                        : "border-transparent text-slate-300 hover:bg-white/[0.04]"
                    )}
                  >
                    {version}
                  </button>
                ))}
              </div>
            </div>
            <p className="-mt-2 text-xs text-slate-600 sm:col-span-2">
              Use 4.1 only if your NAS requires it. The share path is usually different for 4.1.
            </p>
            <div className="sm:col-span-2">
              <Field
                label="Export Path"
                field="SHARE_NAME"
                placeholder="/volume1/TeslaCam"
                data={data}
                onChange={onChange}
                hint="Exact export path on the NAS"
                error={req("SHARE_NAME", ["nfs"])}
                action={
                  <button
                    type="button"
                    onClick={handleFindShares}
                    disabled={busy || !nfsServer}
                    className={cn(
                      "flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-3 py-2 text-sm font-medium transition-colors",
                      busy || !nfsServer
                        ? "cursor-not-allowed border-white/5 text-slate-600"
                        : "border-white/10 text-slate-300 hover:bg-white/5 hover:text-slate-100"
                    )}
                  >
                    {finding ? (
                      <>
                        <ProgressActivityIcon className="h-3.5 w-3.5 animate-spin" />
                        {testStage ?? "Finding shares..."}
                      </>
                    ) : (
                      "Find shares"
                    )}
                  </button>
                }
              />
            </div>
          </div>

          {shareList?.error && (
            <div className="flex items-start gap-1.5 text-sm text-red-400">
              <CancelIcon className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{shareList.error}</span>
            </div>
          )}

          {shareList && !shareList.error && (
            <div className="space-y-2">
              {noneShared && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2">
                  <WarningIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                  <p className="text-xs text-amber-300">
                    {shareList.piAddress
                      ? `Your NAS isn't sharing anything with this Pi. Add this address to its NFS allowed list: ${shareList.piAddress}`
                      : "Your NAS isn't sharing anything with this Pi. Add this Pi's address to its NFS allowed list."}
                  </p>
                </div>
              )}
              {shareList.shares.length > 0 && (
                <>
                  <p className="text-xs text-slate-500">
                    Shared by your NAS. Choose one to fill in the path.
                  </p>
                  <ul className="space-y-1.5">
                    {shareList.shares.map((share) => {
                      const selected = data.SHARE_NAME === share.path
                      return (
                        <li key={share.path}>
                          <button
                            type="button"
                            onClick={() => { onChange("SHARE_NAME", share.path); setTestResult(null) }}
                            className={cn(
                              "flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-0.5 rounded-lg border px-3 py-2 text-left transition-colors",
                              selected
                                ? "border-blue-500/40 bg-blue-500/10"
                                : "border-white/5 bg-white/[0.02] hover:border-white/10 hover:bg-white/[0.04]"
                            )}
                          >
                            <span className={cn("break-all font-mono text-sm", selected ? "text-blue-400" : "text-slate-300")}>
                              {share.path}
                            </span>
                            {share.allowed === false && (
                              <span className="text-xs text-amber-400">Not shared with this Pi</span>
                            )}
                            {share.allowed === null && share.clients && (
                              <span className="break-all text-xs text-slate-500">Shared with {share.clients}</span>
                            )}
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* Test Connection */}
      {system !== "none" && (
        <div className="flex items-center gap-3">
          <button
            onClick={handleTest}
            disabled={busy || !canTest()}
            className={cn(
              "flex items-center gap-1.5 rounded-lg border px-4 py-2 text-sm font-medium transition-colors",
              busy || !canTest()
                ? "cursor-not-allowed border-white/5 text-slate-600"
                : "border-white/10 text-slate-300 hover:bg-white/5 hover:text-slate-100"
            )}
          >
            {testing ? (
              <>
                <ProgressActivityIcon className="h-3.5 w-3.5 animate-spin" />
                {testStage ?? "Testing..."}
              </>
            ) : (
              "Test Connection"
            )}
          </button>
          {testResult && (
            <div className={cn("flex items-center gap-1.5 text-sm", testResult.success ? "text-emerald-400" : "text-red-400")}>
              {testResult.success ? (
                <>
                  <CheckCircleIcon className="h-4 w-4" />
                  Connection successful
                </>
              ) : (
                <>
                  <CancelIcon className="h-4 w-4 shrink-0" />
                  <span className="line-clamp-2">{testResult.error || "Connection failed"}</span>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* Archive options */}
      {system !== "none" && (
        <div className="space-y-2">
          <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
            What to Archive
          </p>
          {[
            { field: "ARCHIVE_SAVEDCLIPS", label: "Saved Clips", def: "true" },
            { field: "ARCHIVE_SENTRYCLIPS", label: "Sentry Clips", def: "true" },
            { field: "ARCHIVE_RECENTCLIPS", label: "Recent Clips", def: "true" },
            { field: "ARCHIVE_TRACKMODECLIPS", label: "Track Mode Clips", def: "true" },
          ].map(({ field, label, def }) => (
            <div key={field}>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={(data[field] ?? def) === "true"}
                  onChange={(e) => onChange(field, e.target.checked ? "true" : "false")}
                  className="h-4 w-4 rounded border-white/20 bg-white/5 accent-blue-500"
                />
                <span className="text-sm text-slate-300">{label}</span>
              </label>
              {field === "ARCHIVE_RECENTCLIPS" && (data.ARCHIVE_RECENTCLIPS ?? "true") === "true" && (
                <div className="ml-6 space-y-1">
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={data.ARCHIVE_RECENTCLIPS_DRIVING_ONLY === "true"}
                      onChange={(e) => onChange("ARCHIVE_RECENTCLIPS_DRIVING_ONLY", e.target.checked ? "true" : "false")}
                      className="h-4 w-4 rounded border-white/20 bg-white/5 accent-blue-500"
                    />
                    <span className="text-sm text-slate-300">Only Recent Clips from driving</span>
                  </label>
                  <p className="text-xs text-slate-500">
                    Recent Clips recorded while the car was parked aren&apos;t archived. Cars that don&apos;t
                    record driving data keep all their Recent Clips.
                  </p>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Config backup location */}
      <div className="space-y-2 rounded-lg border border-white/5 bg-white/[0.02] p-4">
        <div className="flex items-center gap-2">
          <SaveIcon className="h-4 w-4 text-blue-400" />
          <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
            Config Backup Location
          </p>
        </div>
        <p className="text-xs text-slate-500">
          Your configuration is automatically backed up after each archive.
          Choose where to store backups for easy recovery if the SD card fails.
        </p>
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => onChange("_BACKUP_LOCATION", "archive")}
            className={cn(
              "rounded-xl border px-3 py-3 text-left text-xs transition-all",
              (data._BACKUP_LOCATION ?? "archive") === "archive"
                ? "border-blue-500/40 bg-blue-500/10 text-blue-400 shadow-[0_0_12px_rgba(59,130,246,0.1)]"
                : "border-white/5 bg-white/[0.02] text-slate-400 hover:bg-white/[0.05] hover:border-white/10"
            )}
          >
            <ArchiveIcon className="mb-1 h-4 w-4" />
            <span className="font-semibold">Archive Server</span>
            <br />
            <span className="text-[10px] opacity-60">Same location as footage</span>
          </button>
          <button
            type="button"
            onClick={() => onChange("_BACKUP_LOCATION", "ssd")}
            className={cn(
              "rounded-xl border px-3 py-3 text-left text-xs transition-all",
              data._BACKUP_LOCATION === "ssd"
                ? "border-blue-500/40 bg-blue-500/10 text-blue-400 shadow-[0_0_12px_rgba(59,130,246,0.1)]"
                : "border-white/5 bg-white/[0.02] text-slate-400 hover:bg-white/[0.05] hover:border-white/10"
            )}
          >
            <HardDriveIcon className="mb-1 h-4 w-4" />
            <span className="font-semibold">Local SSD</span>
            <br />
            <span className="text-[10px] opacity-60">On the data drive</span>
          </button>
        </div>
      </div>
    </div>
  )
}
