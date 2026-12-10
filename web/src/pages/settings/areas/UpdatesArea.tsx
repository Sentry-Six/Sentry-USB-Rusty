import type { ReactNode } from "react"
import { ProgressActivityIcon } from "@/components/icons"
import { useAreaScope } from "@/components/settings/rows/rowContext"
import {
  AdvancedGroup, AreaActions, RowButton, RowError, RowSwitch, SettingRow, SettingsGroup,
} from "@/components/settings/rows/SettingsRows"
import { CommitInput, LinkButton } from "@/components/settings/areas/system/parts"
import { InstallFromFile } from "@/components/settings/areas/updates/InstallFromFile"
import { SystemPackages } from "@/components/settings/areas/updates/SystemPackages"
import { UpdateProgressModal } from "@/components/settings/areas/updates/UpdateProgressModal"
import { useUpdates, type ReleaseInfo, type Updates } from "@/components/settings/areas/updates/useUpdates"
import { InfoButton } from "@/components/ui/InfoButton"
import { useSetting, usePref } from "@/lib/settings/configDraft"
import { cn } from "@/lib/utils"

function VersionChip({ version, developer }: { version: string | null; developer: boolean }) {
  return (
    <span className={cn("t-mono rounded-md px-[7px] py-0.5 text-[11px] font-medium",
      developer ? "bg-amber-400/15 text-amber-300" : "bg-white/[0.06] text-slate-300")}>
      {version ?? "…"}
    </span>
  )
}

function CheckButton({ updates, kind = "default" }: { updates: Updates; kind?: "default" | "primary" }) {
  return (
    <RowButton kind={kind} onClick={() => { void updates.check() }} disabled={updates.checking || updates.installing}>
      {updates.checking ? <><ProgressActivityIcon className="h-3.5 w-3.5 animate-spin" /> Checking</> : "Check for updates"}
    </RowButton>
  )
}

/** An update on offer: its version, the release notes and the button that installs it. */
function OfferRow({ label, hint, release, action, kind, updates }: {
  label: string
  hint: string
  release: ReleaseInfo
  action: string
  kind: "solid" | "primary" | "default"
  updates: Updates
}) {
  return (
    <SettingRow id="installed" label={`${label}: ${release.version}`} hint={hint}>
      {release.release_url && <LinkButton href={release.release_url}>Notes</LinkButton>}
      <RowButton kind={kind} disabled={updates.installing} onClick={() => { void updates.install(release.version) }}>{action}</RowButton>
    </SettingRow>
  )
}

function ThisVersion({ updates }: { updates: Updates }) {
  const { filter } = useAreaScope()
  const { version, developerBuild, updateStatus, updateError, updateMessage, stable, prerelease, revert, revertPrerelease } = updates
  const idle = updateStatus === "idle"
  const note = developerBuild ? "developer build"
    : updateStatus === "done" ? updateMessage ?? undefined
      : updates.installing ? updateMessage ?? "Installing…"
        : undefined
  const error = updateStatus === "error" ? updateError || "Update failed." : idle ? updateError : null
  return (
    <SettingsGroup title="This version">
      <SettingRow id="installed" label="Installed" hint={note} below={error && <RowError>{error}</RowError>}>
        <VersionChip version={version} developer={developerBuild} />
        {/* The area's heading holds this button; search results have no heading. */}
        {filter && <CheckButton updates={updates} />}
      </SettingRow>
      {developerBuild && (
        <SettingRow id="installed">
          <div className="flex flex-wrap justify-end gap-2">
            {revert?.release_url && <LinkButton href={revert.release_url}>Notes</LinkButton>}
            {/* The pre-release the build was made on is older than the build, so it is no update. */}
            {revertPrerelease && (
              <RowButton kind="solid" disabled={updates.installing || updates.checking}
                onClick={() => { void updates.install(revertPrerelease.version) }}>
                Return to pre-release {revertPrerelease.version}
              </RowButton>
            )}
            <RowButton kind={revertPrerelease ? "default" : "solid"} disabled={updates.installing || updates.checking}
              onClick={() => { void (revert ? updates.install(revert.version) : updates.check()) }}>
              Return to official release
            </RowButton>
          </div>
        </SettingRow>
      )}
      {idle && stable && (
        <OfferRow label="Stable" hint="Updates server, scripts & BLE daemon." release={stable} action="Install" kind="solid" updates={updates} />
      )}
      {idle && prerelease && (
        <OfferRow label="Pre-release" hint="Test build — may contain bugs." release={prerelease} action="Install" kind="default" updates={updates} />
      )}
      {idle && revert && !developerBuild && (
        <OfferRow label="Revert to Stable" hint="Downgrade from pre-release to latest stable." release={revert} action="Revert" kind="primary" updates={updates} />
      )}
    </SettingsGroup>
  )
}

/** A preference switch stored as two words ("enabled"/"disabled", "prerelease"/"stable"). */
function PrefSwitch({ settingKey, label, hint, on, off, isOn, info }: {
  settingKey: string
  label: string
  hint?: string
  on: string
  off: string
  isOn: (value: unknown) => boolean
  info: { title: string; body: ReactNode }
}) {
  const pref = usePref(settingKey)
  return (
    <SettingRow settingKey={settingKey} label={label} hint={hint}>
      <InfoButton title={info.title}>{info.body}</InfoButton>
      <RowSwitch label={label} checked={isOn(pref.value)} disabled={!pref.ready} onChange={(next) => { void pref.set(next ? on : off) }} />
    </SettingRow>
  )
}

export default function UpdatesArea() {
  const channel = usePref("update_channel")
  const updates = useUpdates({ includePrerelease: channel.value === "prerelease" })
  const repo = useSetting("REPO")
  return (
    <>
      <AreaActions><CheckButton updates={updates} kind="primary" /></AreaActions>

      <ThisVersion updates={updates} />

      <SettingsGroup title="Automatic">
        <PrefSwitch settingKey="auto_install_stable_updates" label="Install stable updates automatically" hint="After archiving. Restarts the Pi."
          on="enabled" off="disabled" isOn={(value) => value === "enabled"}
          info={{
            title: "Automatic updates",
            body: <>
              <p>Installs newer stable releases after archiving new footage and finishing all follow-up work. Pre-releases are never installed automatically.</p>
              <ul className="list-disc space-y-2 pl-5">
                <li>The archive must still be reachable after downloading.</li>
                <li>With Tesla BLE paired, the car must report Park and Sentry Mode off. The Sentry Mode check is skipped when SentryUSB uses it for keep-awake.</li>
                <li>Without BLE pairing, only archive reachability is checked at this final step.</li>
              </ul>
              <p>If a required check fails or the car’s state is unknown, the update waits until the next successful archive with new footage.</p>
              <p>Installation restarts the device and briefly disconnects the USB drive.</p>
            </>,
          }} />
        <PrefSwitch settingKey="auto_update_check" label="Check after archiving"
          on="enabled" off="disabled" isOn={(value) => value !== "disabled"}
          info={{
            title: "Update checks",
            body: <p>Checks GitHub releases after each archive cycle. This only checks availability; automatic installation is controlled separately.</p>,
          }} />
        <PrefSwitch settingKey="update_channel" label="Include pre-releases"
          on="prerelease" off="stable" isOn={(value) => value === "prerelease"}
          info={{
            title: "Pre-release updates",
            body: <p>Includes test builds when checking for updates. These builds may contain bugs. Automatic installation still uses stable releases only.</p>,
          }} />
      </SettingsGroup>

      <SettingsGroup title="Install from a file">
        <InstallFromFile />
      </SettingsGroup>

      <SystemPackages />

      <AdvancedGroup>
        <SettingRow settingKey="REPO" label="Update source"
          hint="Forks must keep the original repo name (Sentry-USB-Rusty) and use semver-compatible release tags (e.g. v1.2.3).">
          <CommitInput aria-label="Update source" placeholder="Sentry-Six" value={repo.value} disabled={!repo.ready} onCommit={repo.set} />
        </SettingRow>
      </AdvancedGroup>

      <UpdateProgressModal updates={updates} />
    </>
  )
}
