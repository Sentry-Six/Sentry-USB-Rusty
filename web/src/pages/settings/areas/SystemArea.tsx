import { DeviceModals } from "@/components/settings/areas/system/DeviceModals"
import { BackupRestore } from "@/components/settings/areas/system/BackupRestore"
import { ClockBattery } from "@/components/settings/areas/system/ClockBattery"
import { ConfigEditorButton } from "@/components/settings/areas/system/ConfigEditorButton"
import { LinkButton } from "@/components/settings/areas/system/parts"
import { RowInput } from "@/components/settings/rows/RowControls"
import { PiFacts } from "@/components/settings/areas/system/PiFacts"
import { TemperatureInput } from "@/components/settings/areas/system/TemperatureInput"
import { useDeviceTools, type DeviceTools } from "@/components/settings/areas/system/useDeviceTools"
import {
  AdvancedGroup, AreaActions, RowButton, RowError, RowSwitch, SettingRow, SettingsGroup,
} from "@/components/settings/rows/SettingsRows"
import { useSetting } from "@/lib/settings/configDraft"
import { useUnits } from "@/lib/units"
import { useSettingsShell } from "../shellContext"

function RestartButton({ tools }: { tools: DeviceTools }) {
  return (
    <RowButton kind="danger" disabled={tools.restarting} onClick={() => { void tools.restart() }}>{tools.restartLabel}</RowButton>
  )
}

/** A staged text setting with a plain box. */
function TextSetting({ settingKey, label, placeholder, small, suffix }: {
  settingKey: string
  label: string
  placeholder?: string
  small?: boolean
  suffix?: string
}) {
  const setting = useSetting(settingKey)
  return (
    <SettingRow settingKey={settingKey} label={label}>
      <RowInput aria-label={label} small={small} suffix={suffix} placeholder={placeholder} value={setting.value}
        disabled={!setting.ready} onChange={(event) => setting.set(event.target.value)} />
    </SettingRow>
  )
}

export default function SystemArea() {
  const { status, refreshStatus, version, hostname, runSetup, setupBusy } = useSettingsShell()
  const tools = useDeviceTools(status, refreshStatus)
  const { systemTempF } = useUnits()
  const postArchive = useSetting("TEMPERATURE_POSTARCHIVE")
  const systemUnit = useSetting("SYSTEM_TEMPERATURE_UNIT")
  const tempUnit = useSetting("TEMPERATURE_UNIT")
  // The wizard's rule: the thresholds are typed in the Pi-temperature unit.
  const fahrenheit = (systemUnit.value || tempUnit.value) === "F"
  const isPi5 = !!status?.sbc_model?.includes("Raspberry Pi 5")
  const postArchiveOn = (postArchive.value || "true") === "true"

  return (
    <>
      <AreaActions>
        <RowButton onClick={tools.openHealth}>Health check</RowButton>
        <RestartButton tools={tools} />
      </AreaActions>

      <SettingsGroup title="This Pi">
        <SettingRow id="this-pi">
          <PiFacts status={status} hostname={hostname} version={version} systemTempF={systemTempF} />
        </SettingRow>
        <SettingRow id="pi-tools" below={tools.error && <RowError>{tools.error}</RowError>}>
          <div className="flex flex-wrap gap-2">
            <RowButton onClick={tools.openHealth}>Health check</RowButton>
            <RowButton onClick={tools.openSpeed}>Speed test</RowButton>
            <RowButton disabled={tools.toggling} onClick={() => { void tools.toggleUsb() }}>{tools.usbLabel}</RowButton>
            <RestartButton tools={tools} />
          </div>
        </SettingRow>
      </SettingsGroup>

      {isPi5 && <ClockBattery />}

      <BackupRestore version={version} hostname={hostname} onRunSetup={runSetup} setupBusy={setupBusy} />

      <SettingsGroup title="About">
        <SettingRow id="about">
          <div className="flex flex-wrap gap-2">
            <LinkButton href="https://github.com/Sentry-Six/Sentry-USB-Rusty">GitHub repository ↗</LinkButton>
            <LinkButton href="https://discord.gg/9QZEzVwdnt">Discord community ↗</LinkButton>
            {/* Served from web/public; tools/third-party-notices.py writes it. */}
            <LinkButton href="/THIRD-PARTY-NOTICES.txt">Open-source licenses ↗</LinkButton>
          </div>
        </SettingRow>
      </SettingsGroup>

      <AdvancedGroup>
        <SettingRow settingKey="TEMPERATURE_WARNING" label="Temperature warning">
          <TemperatureInput settingKey="TEMPERATURE_WARNING" label="Temperature warning" fahrenheit={fahrenheit} />
        </SettingRow>
        <SettingRow settingKey="TEMPERATURE_CAUTION" label="Temperature caution">
          <TemperatureInput settingKey="TEMPERATURE_CAUTION" label="Temperature caution" fahrenheit={fahrenheit} />
        </SettingRow>
        <TextSetting settingKey="TEMPERATURE_INTERVAL" label="Temperature log interval" placeholder="60" small suffix="min" />
        <SettingRow settingKey="TEMPERATURE_POSTARCHIVE" label="Log temperature after each archive">
          <RowSwitch label="Log temperature after each archive" checked={postArchiveOn} disabled={!postArchive.ready}
            onChange={(on) => postArchive.set(on ? (postArchive.saved === "" ? "" : "true") : "false")} />
        </SettingRow>
        <TextSetting settingKey="CPU_GOVERNOR" label="CPU governor" placeholder="conservative" />
        <TextSetting settingKey="DIRTY_BACKGROUND_BYTES" label="Dirty background bytes" placeholder="65536" small />
        <SettingRow id="root-size" label="Root size">
          <span className="text-xs font-medium text-slate-300">Locked after first setup</span>
        </SettingRow>
        <SettingRow id="config-editor" label="Configuration file">
          <ConfigEditorButton />
        </SettingRow>
      </AdvancedGroup>

      <DeviceModals tools={tools} />
    </>
  )
}
