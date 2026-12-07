import { HomeAssistantConnections } from "@/components/settings/areas/integrations/HomeAssistantConnections"
import { Callout, RowSwitch, SettingRow, SettingsGroup } from "@/components/settings/rows/SettingsRows"
import { usePref, useSetting } from "@/lib/settings/configDraft"
import { homeAssistantEnabled } from "@/lib/setup/homeAssistant"

/** A community feature is on unless its preference says "disabled". */
function featureOn(value: unknown): boolean {
  return value == null || value !== "disabled"
}

export default function IntegrationsArea() {
  const homeAssistant = useSetting("HOME_ASSISTANT_ENABLED")
  const haOn = homeAssistantEnabled({ HOME_ASSISTANT_ENABLED: homeAssistant.value })
  // What Home Assistant may change on the car: nothing until turned on.
  const charging = useSetting("HOME_ASSISTANT_CONTROL_CHARGING")
  const climate = useSetting("HOME_ASSISTANT_CONTROL_CLIMATE")
  const sentry = useSetting("HOME_ASSISTANT_CONTROL_SENTRY")
  const wraps = usePref("community_wraps_enabled")
  const chimes = usePref("community_chimes_enabled")
  const wrapsOn = featureOn(wraps.value)
  const chimesOn = featureOn(chimes.value)

  return (
    <>
      <SettingsGroup title="Home Assistant">
        <SettingRow id="home-assistant" settingKey="HOME_ASSISTANT_ENABLED" label="Let Home Assistant read this Sentry USB"
          hint="It can't see the car's location.">
          <RowSwitch label="Let Home Assistant read this Sentry USB" checked={haOn} disabled={!homeAssistant.ready}
            onChange={(next) => homeAssistant.set(String(next))} />
        </SettingRow>
        {haOn && homeAssistant.ready && (
          <>
            <SettingRow id="home-assistant-charging" settingKey="HOME_ASSISTANT_CONTROL_CHARGING" label="Control charging"
              hint="Limit, current, port, start and stop">
              <RowSwitch label="Control charging" checked={charging.value === "true"} disabled={!charging.ready}
                onChange={(next) => charging.set(String(next))} />
            </SettingRow>
            <SettingRow id="home-assistant-climate" settingKey="HOME_ASSISTANT_CONTROL_CLIMATE" label="Control climate"
              hint="On, off and temperature">
              <RowSwitch label="Control climate" checked={climate.value === "true"} disabled={!climate.ready}
                onChange={(next) => climate.set(String(next))} />
            </SettingRow>
            <SettingRow id="home-assistant-sentry" settingKey="HOME_ASSISTANT_CONTROL_SENTRY" label="Control Sentry Mode">
              <RowSwitch label="Control Sentry Mode" checked={sentry.value === "true"} disabled={!sentry.ready}
                onChange={(next) => sentry.set(String(next))} />
            </SettingRow>
          </>
        )}
        {haOn && homeAssistant.ready && (
          <SettingRow id="home-assistant-connections">
            {/* Read again when the switch turns on. */}
            <HomeAssistantConnections key={homeAssistant.saved} />
          </SettingRow>
        )}
      </SettingsGroup>

      <SettingsGroup title="Community">
        <SettingRow id="community-wraps" settingKey="community_wraps_enabled" label="Wraps & License Plates">
          <RowSwitch label="Wraps & License Plates" checked={wrapsOn} disabled={!wraps.ready}
            onChange={(next) => void wraps.set(next ? "enabled" : "disabled")} />
        </SettingRow>
        <SettingRow id="community-chimes" settingKey="community_chimes_enabled" label="Lock Chimes"
          below={wraps.ready && !wrapsOn && !chimesOn && (
            <Callout tone="amber">Both features disabled. The Community tab will be hidden — you can re-enable either feature later from Settings.</Callout>
          )}>
          <RowSwitch label="Lock Chimes" checked={chimesOn} disabled={!chimes.ready}
            onChange={(next) => void chimes.set(next ? "enabled" : "disabled")} />
        </SettingRow>
      </SettingsGroup>
    </>
  )
}
