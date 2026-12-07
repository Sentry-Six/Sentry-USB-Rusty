import { useState, type ReactNode } from "react"
import { CancelIcon, CheckCircleIcon, ProgressActivityIcon } from "@/components/icons"
import { Callout, RowButton, RowError, SettingRow } from "@/components/settings/rows/SettingsRows"
import { NasSSHKey } from "@/components/setup/NasSSHKey"
import { useConfigDraft, useSetting } from "@/lib/settings/configDraft"
import { rsyncOwnerError, rsyncSshPortError } from "@/lib/setup/rsyncPort"
import type { SetupFormData } from "@/lib/setup/types"
import { cn } from "@/lib/utils"
import { RowSegmented } from "@/components/settings/rows/RowControls"
import { InputRow } from "./controls"
import type { ArchiveTest } from "./useArchiveTest"

const SYSTEMS = [
  { value: "nfs", label: "NFS" },
  { value: "cifs", label: "SMB" },
  { value: "rsync", label: "rsync" },
  { value: "rclone", label: "rclone" },
  { value: "none", label: "None" },
]

/** The method as the Pi reads it: unset means no archive. */
function archiveSystem(data: SetupFormData): string {
  return data.ARCHIVE_SYSTEM || "none"
}

/** The wizard's message for an empty required field, in its wording. */
function required(data: SetupFormData, key: string, message: string): string | null {
  return data[key]?.trim() ? null : message
}

/** Whether Test connection can run, as the wizard decides it. */
function canTest(system: string, data: SetupFormData): boolean {
  const has = (key: string) => !!data[key]?.trim()
  if (system === "cifs") return has("ARCHIVE_SERVER") && has("SHARE_NAME") && has("SHARE_USER") && has("SHARE_PASSWORD")
  // A bad port would make the Pi reject the probe.
  if (system === "rsync") return !rsyncSshPortError(data.RSYNC_SSH_PORT) && has("RSYNC_SERVER") && has("RSYNC_USER") && has("RSYNC_PATH")
  if (system === "rclone") return has("RCLONE_DRIVE") && has("RCLONE_PATH")
  if (system === "nfs") return has("ARCHIVE_SERVER") && has("SHARE_NAME")
  return false
}

/** "Where it goes": the archive method and, for it, the wizard's fields. */
export function ArchiveDestination({ archive }: { archive: ArchiveTest }) {
  const { draft } = useConfigDraft()
  const method = useSetting("ARCHIVE_SYSTEM")
  const system = archiveSystem(draft)
  // Lifted here so the key stays shown while switching methods.
  const [pubKey, setPubKey] = useState<string | null>(null)

  return (
    <>
      <SettingRow settingKey="ARCHIVE_SYSTEM" label="Archive to">
        <RowSegmented label="Archive to" options={SYSTEMS} value={system} disabled={!method.ready}
          onChange={(next) => { method.set(next); archive.clearResult() }} />
      </SettingRow>
      {system === "nfs" && <NfsRows archive={archive} draft={draft} />}
      {system === "cifs" && (
        <>
          <InputRow id="smb-server" settingKey="ARCHIVE_SERVER" label="Server"
            error={required(draft, "ARCHIVE_SERVER", "Archive Server is required.")} />
          <InputRow id="smb-share" settingKey="SHARE_NAME" label="Share name" placeholder="TeslaCam" hint="The share name only, not a full path"
            error={required(draft, "SHARE_NAME", "Share Name is required.")} />
          <InputRow settingKey="SHARE_USER" label="Username" error={required(draft, "SHARE_USER", "Username is required.")} />
          <InputRow settingKey="SHARE_PASSWORD" label="Password" secret error={required(draft, "SHARE_PASSWORD", "Password is required.")} />
          <TestRow archive={archive} draft={draft} system={system} />
        </>
      )}
      {system === "rsync" && (
        <>
          <InputRow settingKey="RSYNC_SERVER" label="Server" error={required(draft, "RSYNC_SERVER", "Server is required.")} />
          <InputRow settingKey="RSYNC_USER" label="Username" error={required(draft, "RSYNC_USER", "Username is required.")} />
          <InputRow settingKey="RSYNC_PATH" label="Remote path" error={required(draft, "RSYNC_PATH", "Remote Path is required.")} />
          <InputRow settingKey="RSYNC_SSH_PORT" label="SSH port" placeholder="22" small error={rsyncSshPortError(draft.RSYNC_SSH_PORT)} />
          <InputRow settingKey="RSYNC_CHOWN" label="File owner" hint="user:group on the server" placeholder="99:100" small error={rsyncOwnerError(draft.RSYNC_CHOWN)} />
          <SettingRow id="rsync-ssh-key">
            {/* Only a valid port, or its instructions would show the typo. */}
            <NasSSHKey pubKey={pubKey} setPubKey={setPubKey}
              sshPort={rsyncSshPortError(draft.RSYNC_SSH_PORT) ? null : draft.RSYNC_SSH_PORT?.trim() || null} />
          </SettingRow>
          <TestRow archive={archive} draft={draft} system={system} />
        </>
      )}
      {system === "rclone" && (
        <>
          <InputRow settingKey="RCLONE_DRIVE" label="Remote name" error={required(draft, "RCLONE_DRIVE", "Remote Name is required.")} />
          <InputRow settingKey="RCLONE_PATH" label="Remote path" error={required(draft, "RCLONE_PATH", "Remote Path is required.")} />
          <InputRow id="rclone-server" settingKey="ARCHIVE_SERVER" label="Archive server" placeholder="8.8.8.8" hint="For connectivity checks"
            error={required(draft, "ARCHIVE_SERVER", "Archive Server (for connectivity check) is required for rclone.")} />
          <TestRow archive={archive} draft={draft} system={system} />
        </>
      )}
    </>
  )
}

function NfsRows({ archive, draft }: { archive: ArchiveTest; draft: SetupFormData }) {
  const version = useSetting("NFS_VERSION")
  const share = useSetting("SHARE_NAME")
  const server = draft.ARCHIVE_SERVER?.trim() ?? ""
  // Unset means 3, which every install used before the choice existed.
  const nfsVersion = version.value.trim() || "3"
  const badVersion = nfsVersion !== "3" && nfsVersion !== "4.1" ? "NFS Version must be 3 or 4.1." : null
  // A list from one NAS says nothing about another, and share paths differ
  // between NFS versions.
  const list = archive.shareSearch && archive.shareSearch.server === server && archive.shareSearch.version === nfsVersion
    ? archive.shareSearch : null
  const noneShared = !!list && !list.error && list.shares.every((found) => found.allowed === false)

  return (
    <>
      <InputRow id="nfs-server" settingKey="ARCHIVE_SERVER" label="NFS server"
        error={required(draft, "ARCHIVE_SERVER", "NFS Server is required.")} />
      <SettingRow settingKey="NFS_VERSION" label="NFS version" hint="Use 4.1 only if your NAS requires it"
        below={badVersion && <RowError>{badVersion}</RowError>}>
        <RowSegmented label="NFS version" value={nfsVersion} disabled={!version.ready}
          options={[{ value: "3", label: "3" }, { value: "4.1", label: "4.1" }]}
          onChange={(next) => { version.set(next); archive.clearResult(); archive.clearShares() }} />
      </SettingRow>
      <InputRow id="nfs-export" settingKey="SHARE_NAME" label="Export path" placeholder="/volume1/TeslaCam"
        error={required(draft, "SHARE_NAME", "Export Path is required.")} />
      <TestRow archive={archive} draft={draft} system="nfs"
        find={
          <RowButton disabled={archive.busy || !server} onClick={() => void archive.findShares(server, nfsVersion)}>
            {archive.finding ? <><ProgressActivityIcon className="h-3.5 w-3.5 animate-spin" />{archive.stage ?? "Finding shares..."}</> : "Find shares"}
          </RowButton>
        }
        below={list && (
          <div className="space-y-2">
            {list.error && (
              <p role="alert" className="flex items-start gap-1.5 text-xs text-red-300">
                <CancelIcon className="mt-px h-3.5 w-3.5 shrink-0" />{list.error}
              </p>
            )}
            {noneShared && (
              <Callout tone="amber">
                {list.piAddress
                  ? `Your NAS isn't sharing anything with this Pi. Add this address to its NFS allowed list: ${list.piAddress}`
                  : "Your NAS isn't sharing anything with this Pi. Add this Pi's address to its NFS allowed list."}
              </Callout>
            )}
            {!list.error && list.shares.length > 0 && (
              <ul className="space-y-1.5">
                {list.shares.map((found) => {
                  const selected = share.value === found.path
                  return (
                    <li key={found.path}>
                      <button type="button" aria-pressed={selected} onClick={() => { share.set(found.path); archive.clearResult() }}
                        className={cn(
                          "flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-0.5 rounded-lg border px-3 py-2 text-left transition-colors",
                          selected ? "border-blue-500/40 bg-blue-500/10" : "border-white/5 bg-white/[0.02] hover:border-white/10 hover:bg-white/[0.04]",
                        )}>
                        <span className={cn("break-all font-mono text-xs", selected ? "text-blue-400" : "text-slate-300")}>{found.path}</span>
                        {found.allowed === false && <span className="text-xs text-amber-400">Not shared with this Pi</span>}
                        {found.allowed === null && found.clients && <span className="break-all text-xs text-slate-500">Shared with {found.clients}</span>}
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        )} />
    </>
  )
}

/** Test connection, with its outcome beside it. NFS adds Find shares and its list. */
function TestRow({ archive, draft, system, find, below }: {
  archive: ArchiveTest
  draft: SetupFormData
  system: string
  find?: ReactNode
  below?: ReactNode
}) {
  const result = archive.result
  return (
    <SettingRow id="archive-test" below={below}>
      <div className="flex flex-wrap items-center gap-2">
        {find}
        <RowButton disabled={archive.busy || !canTest(system, draft)} onClick={() => void archive.test(draft)}>
          {archive.testing ? <><ProgressActivityIcon className="h-3.5 w-3.5 animate-spin" />{archive.stage ?? "Testing..."}</> : "Test connection"}
        </RowButton>
        {result && (
          <span role="status" className={cn("flex min-w-0 items-center gap-1.5 text-xs", result.success ? "text-emerald-400" : "text-red-300")}>
            {result.success
              ? <><CheckCircleIcon className="h-3.5 w-3.5 shrink-0" />Connection successful</>
              : <><CancelIcon className="h-3.5 w-3.5 shrink-0" /><span className="line-clamp-2">{result.error || "Connection failed"}</span></>}
          </span>
        )}
      </div>
    </SettingRow>
  )
}
