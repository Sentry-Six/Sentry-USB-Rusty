import { rowInputClass } from "@/components/settings/rows/rowInputClass"
import { useState } from "react"
import { DataWeSendInfo, DeviceCountingInfo } from "@/components/settings/areas/security/privacyInfo"
import { RowButton, RowError, RowSwitch, SettingRow, SettingsGroup } from "@/components/settings/rows/SettingsRows"
import { SecretInput } from "@/components/setup/SecretInput"
import { InfoButton } from "@/components/ui/InfoButton"
import { Modal } from "@/components/ui/Modal"
import { usePref, useSetting } from "@/lib/settings/configDraft"
import { securityError } from "@/lib/setup/validation"

const LINK = "inline-flex items-center rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:bg-white/10"

export default function SecurityArea() {
  return (
    <>
      <WebLoginGroup />
      <PrivacyGroup />
    </>
  )
}

function WebLoginGroup() {
  const username = useSetting("WEB_USERNAME")
  const password = useSetting("WEB_PASSWORD")
  const error = securityError({ WEB_USERNAME: username.value, WEB_PASSWORD: password.value })
  const userMissing = !!error && !username.value.trim()
  const passwordMissing = !!error && !password.value.trim()
  return (
    <SettingsGroup title="Web login">
      <SettingRow settingKey="WEB_USERNAME" label="Username" hint="Leave empty to disable web auth">
        <input type="text" aria-label="Username" value={username.value} placeholder="pi" autoComplete="off" disabled={!username.ready}
          onChange={(event) => username.set(event.target.value)} className={rowInputClass({ bad: userMissing })} />
      </SettingRow>
      <SettingRow settingKey="WEB_PASSWORD" label="Password" below={error && <RowError>{error}</RowError>}>
        <SecretInput label="Password" value={password.value} placeholder="password" readOnly={!password.ready}
          onChange={(next) => password.set(next)} className={rowInputClass({ bad: passwordMissing, className: "pr-8" })} />
      </SettingRow>
    </SettingsGroup>
  )
}

function PrivacyGroup() {
  const counting = usePref("analytics_opt_in")
  const [listOpen, setListOpen] = useState(false)
  return (
    <SettingsGroup title="Privacy">
      <SettingRow id="analytics_opt_in" label="Device counting">
        <InfoButton title="Device counting"><DeviceCountingInfo /></InfoButton>
        <RowSwitch label="Device counting" checked={counting.value === true} disabled={!counting.ready}
          onChange={(on) => void counting.set(on)} />
      </SettingRow>
      <SettingRow id="data-we-send" label="Data we send">
        <RowButton aria-haspopup="dialog" onClick={() => setListOpen(true)}>See the list</RowButton>
        {listOpen && (
          <Modal title="Data we send, and when" onClose={() => setListOpen(false)}>
            <div className="space-y-3 text-sm leading-relaxed text-slate-300"><DataWeSendInfo /></div>
          </Modal>
        )}
      </SettingRow>
      <SettingRow id="legal">
        <div className="flex flex-wrap justify-end gap-2">
          <a href="https://sentry-six.com/terms" target="_blank" rel="noopener noreferrer" className={LINK}>Terms of Service</a>
          <a href="https://sentry-six.com/privacy" target="_blank" rel="noopener noreferrer" className={LINK}>Privacy Policy</a>
        </div>
      </SettingRow>
    </SettingsGroup>
  )
}
