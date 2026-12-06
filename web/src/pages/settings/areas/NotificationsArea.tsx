import { AreaActions, RowSwitch, SettingRow, SettingsGroup } from "@/components/settings/rows/SettingsRows"
import { CommitInput } from "@/components/settings/areas/notifications/fields"
import { PairedPhones } from "@/components/settings/areas/notifications/PairedPhones"
import { SendTestButton } from "@/components/settings/areas/notifications/SendTestButton"
import { ServiceRow } from "@/components/settings/areas/notifications/ServiceRow"
import { EVENTS, SERVICES, eventOn } from "@/components/settings/areas/notifications/services"
import { usePref, useSetting } from "@/lib/settings/configDraft"

export default function NotificationsArea() {
  const push = useSetting("MOBILE_PUSH_ENABLED")
  const title = useSetting("NOTIFICATION_TITLE")
  return (
    <>
      <AreaActions><SendTestButton /></AreaActions>
      <SettingsGroup title="Where they go">
        <SettingRow settingKey="MOBILE_PUSH_ENABLED" label="Sentry Connect app">
          <RowSwitch label="Sentry Connect app" checked={push.value === "true"} disabled={!push.ready}
            onChange={(on) => push.set(on ? "true" : "false")} />
        </SettingRow>
        <SettingRow id="paired-phones" label="Paired phones" below={<PairedPhones />} />
        {SERVICES.map((service) => <ServiceRow key={service.id} service={service} />)}
        <SettingRow settingKey="NOTIFICATION_TITLE" label="Title">
          <CommitInput label="Title" value={title.value} placeholder="SentryUSB" disabled={!title.ready} className="w-52"
            onCommit={(next) => title.set(next)} />
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title="What you hear about">
        {EVENTS.map((event) => <EventRow key={event.key} prefKey={event.key} label={event.label} />)}
      </SettingsGroup>
    </>
  )
}

function EventRow({ prefKey, label }: { prefKey: string; label: string }) {
  const pref = usePref(prefKey)
  return (
    <SettingRow id={prefKey} label={label}>
      <RowSwitch label={label} checked={eventOn(pref.value)} disabled={!pref.ready}
        onChange={(on) => void pref.set(on ? "true" : "false")} />
    </SettingRow>
  )
}
