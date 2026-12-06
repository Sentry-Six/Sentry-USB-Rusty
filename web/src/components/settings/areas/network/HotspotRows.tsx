import { SecretInput } from "@/components/setup/SecretInput"
import { RowError, RowSwitch, SettingRow } from "@/components/settings/rows/SettingsRows"
import { useConfigDraft, useSetting } from "@/lib/settings/configDraft"
import { networkError } from "@/lib/setup/validation"
import { fieldClass } from "./fieldStyles"

/** The name a newly turned-on access point gets, as in the setup wizard. */
export const DEFAULT_AP_SSID = "SENTRYUSB WIFI"

/** The Pi's own WiFi network: on/off, name, password and address. */
export function HotspotRows() {
  const { draft, stageMany } = useConfigDraft()
  const enabled = useSetting("_AP_ENABLED")
  const ssid = useSetting("AP_SSID")
  const pass = useSetting("AP_PASS")
  const ip = useSetting("AP_IP")
  const on = enabled.value === "true"
  const passError = on ? networkError(draft) : null

  return (
    <>
      <SettingRow id="hotspot" settingKey="_AP_ENABLED" label="WiFi access point">
        <RowSwitch label="WiFi access point" checked={on} disabled={!enabled.ready}
          onChange={(next) => {
            if (next) ssid.set(DEFAULT_AP_SSID)
            else stageMany({ AP_SSID: "", AP_PASS: "", AP_IP: "" })
          }} />
      </SettingRow>
      {on && <>
        <SettingRow id="hotspot-name" settingKey="AP_SSID" label="Name">
          <input type="text" aria-label="Access point name" value={ssid.value} placeholder={DEFAULT_AP_SSID}
            autoComplete="off" spellCheck={false} onChange={(event) => ssid.set(event.target.value)} className={fieldClass()} />
        </SettingRow>
        <SettingRow id="hotspot-password" settingKey="AP_PASS" label="Password" hint="Must be at least 8 characters"
          below={passError && <RowError>{passError}</RowError>}>
          <SecretInput label="Access point password" value={pass.value} placeholder="Min 8 characters"
            onChange={(value) => pass.set(value)} className={fieldClass(!!passError, "pr-8")} />
        </SettingRow>
        <SettingRow id="hotspot-ip" settingKey="AP_IP" label="IP address">
          <input type="text" aria-label="Access point IP address" value={ip.value} placeholder="192.168.66.1"
            autoComplete="off" spellCheck={false} onChange={(event) => ip.set(event.target.value)} className={fieldClass()} />
        </SettingRow>
      </>}
    </>
  )
}
