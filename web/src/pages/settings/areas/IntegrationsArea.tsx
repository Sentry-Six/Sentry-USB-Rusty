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
  const wraps = usePref("community_wraps_enabled")
  const chimes = usePref("community_chimes_enabled")
  const wrapsOn = featureOn(wraps.value)
  const chimesOn = featureOn(chimes.value)

  return (
    <>
      <SettingsGroup title="Home Assistant">
        <SettingRow id="home-assistant" settingKey="HOME_ASSISTANT_ENABLED" label="Let Home Assistant read this Sentry USB"
          hint="It can't see the car's location or control anything.">
          <RowSwitch label="Let Home Assistant read this Sentry USB" checked={haOn} disabled={!homeAssistant.ready}
            onChange={(next) => homeAssistant.set(String(next))} />
        </SettingRow>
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
