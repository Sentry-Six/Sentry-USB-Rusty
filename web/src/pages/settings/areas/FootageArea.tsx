import { ArchiveDestination } from "@/components/settings/areas/footage/ArchiveDestination"
import { ArchiveNowButton } from "@/components/settings/areas/footage/ArchiveNowButton"
import { CarDrives } from "@/components/settings/areas/footage/CarDrives"
import { InputRow, SwitchRow } from "@/components/settings/areas/footage/controls"
import { StorageSummary } from "@/components/settings/areas/footage/StorageSummary"
import { useArchiveTest } from "@/components/settings/areas/footage/useArchiveTest"
import { AdvancedGroup, AreaActions, SettingsBlock, SettingsGroup } from "@/components/settings/rows/SettingsRows"
import { StorageRepairCard } from "@/components/settings/sections/StorageRepairCard"
import { useSetting } from "@/lib/settings/configDraft"
import { useSettingsShell } from "../shellContext"

const looselyOn = (value: string) => ["true", "yes", "1", "on"].includes(value.trim().toLowerCase())

export default function FootageArea() {
  const { status, runSetup } = useSettingsShell()
  const archive = useArchiveTest()
  const recent = useSetting("ARCHIVE_RECENTCLIPS")
  const map = useSetting("DRIVE_MAP_ENABLED")
  const system = useSetting("ARCHIVE_SYSTEM").value || "none"

  return (
    <>
      <AreaActions><ArchiveNowButton /></AreaActions>

      <SettingsGroup title="What gets saved">
        {/* Unset means off: the archive loop archives Recent clips only when the file says true. */}
        <SwitchRow settingKey="ARCHIVE_RECENTCLIPS" label="Recent clips" fallback="false" />
        {recent.value === "true" && (
          <SwitchRow settingKey="ARCHIVE_RECENTCLIPS_DRIVING_ONLY" label="Only Recent Clips from driving" />
        )}
        <SwitchRow settingKey="ARCHIVE_SAVEDCLIPS" label="Saved clips" fallback="true" />
        <SwitchRow settingKey="ARCHIVE_SENTRYCLIPS" label="Sentry clips" fallback="true" />
        <SwitchRow settingKey="ARCHIVE_TRACKMODECLIPS" label="Track Mode clips" fallback="true" />
      </SettingsGroup>

      <SettingsGroup title="Where it goes">
        <ArchiveDestination archive={archive} />
      </SettingsGroup>

      <SettingsGroup title="Drives the car sees">
        <CarDrives />
      </SettingsGroup>

      <SettingsGroup title="Storage">
        <StorageSummary status={status} />
        <SettingsBlock id="repair-storage">
          <div className="settings-flat -mt-px border-t border-white/[0.06]"><StorageRepairCard onRunSetup={runSetup} /></div>
        </SettingsBlock>
      </SettingsGroup>

      <AdvancedGroup>
        <InputRow settingKey="SNAPSHOT_INTERVAL" label="Snapshot interval" placeholder="480" small suffix="s"
          hint="About 2 min shorter than the car's Recent Clips retention" />
        <InputRow settingKey="ARCHIVE_DELAY" label="Archive delay" placeholder="20" small suffix="s" />
        <SwitchRow settingKey="DISCONNECT_USB_DURING_ARCHIVE" label="Disconnect USB during archive"
          hint="For parked home archives only. Dashcam and Sentry can’t save clips to this drive while disconnected. Travel Mode keeps it connected." />
        <SwitchRow settingKey="DRIVE_MAP_ENABLED" label="Map drives after archive" fallback="true" />
        {(map.value || "true") === "true" && (
          <SwitchRow settingKey="DRIVE_MAP_WHILE_AWAY" label="Map drives while away" fallback="true" hint="Turn off if the Pi overheats" />
        )}
        {system === "cifs" && (
          <>
            <InputRow settingKey="SHARE_DOMAIN" label="Domain" />
            <InputRow settingKey="CIFS_VERSION" label="SMB version" placeholder="3.0" small />
            <SwitchRow settingKey="CIFS_NOSERVERINO" label="Unraid SMB compatibility" isOn={looselyOn}
              hint="For Unraid shares reporting “Stale file handle”" onToggle={archive.clearResult} />
          </>
        )}
      </AdvancedGroup>
    </>
  )
}
