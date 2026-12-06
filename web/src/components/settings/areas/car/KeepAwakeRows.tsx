import { SecretInput } from "@/components/setup/SecretInput"
import { rowInputClass } from "@/components/settings/rows/rowInputClass"
import { RowButton, RowError, SettingRow } from "@/components/settings/rows/SettingsRows"
import { SelectMenu } from "@/components/ui/SelectMenu"
import { useKeepAwake } from "@/hooks/useKeepAwake"
import { useConfigDraft, useSetting } from "@/lib/settings/configDraft"
import { METHOD_OPTIONS, keepAwakeFieldError, methodPatch, sentryCaseOptions, type KeepAwakeField } from "./keepAwake"

function TextRow({ settingKey, label, placeholder, secret, error }: {
  settingKey: string; label: string; placeholder: string; secret?: boolean; error?: string
}) {
  const setting = useSetting(settingKey)
  const className = rowInputClass({ bad: !!error, width: "full", className: secret ? "pr-8" : undefined })
  return (
    <SettingRow settingKey={settingKey} label={label} below={error && <RowError>{error}</RowError>}>
      <div className="w-64 max-w-full">
        {secret ? (
          <SecretInput label={label} value={setting.value} onChange={setting.set} placeholder={placeholder}
            readOnly={!setting.ready} className={className} />
        ) : (
          <input aria-label={label} value={setting.value} onChange={(event) => setting.set(event.target.value)}
            placeholder={placeholder} disabled={!setting.ready} className={className} />
        )}
      </div>
    </SettingRow>
  )
}

/**
 * Keep the car awake while archiving: the wizard's method, its fields and the
 * Sentry Mode choice, staged together as the wizard stages them.
 */
export function KeepAwakeRows() {
  const { draft, stageMany } = useConfigDraft()
  const method = useSetting("_KEEP_AWAKE_METHOD")
  const sentryCase = useSetting("SENTRY_CASE")
  const current = method.value
  const problem = method.ready ? keepAwakeFieldError(draft) : null
  const errorFor = (field: KeepAwakeField) => (problem?.field === field ? problem.message : undefined)

  return (
    <>
      <SettingRow id="car-keep-awake-method" settingKey="_KEEP_AWAKE_METHOD" label="While archiving"
        below={errorFor("_KEEP_AWAKE_METHOD") && <RowError>{errorFor("_KEEP_AWAKE_METHOD")}</RowError>}>
        <SelectMenu label="While archiving" value={current} options={METHOD_OPTIONS} align="end" disabled={!method.ready}
          onChange={(next) => stageMany(methodPatch(next, draft))} />
      </SettingRow>
      {current === "teslafi" && (
        <TextRow settingKey="TESLAFI_API_TOKEN" label="TeslaFi API token" placeholder="Your TeslaFi API token" secret
          error={errorFor("TESLAFI_API_TOKEN")} />
      )}
      {current === "tessie" && (
        <>
          <TextRow settingKey="TESSIE_API_TOKEN" label="Tessie API token" placeholder="Your Tessie API token" secret
            error={errorFor("TESSIE_API_TOKEN")} />
          <TextRow settingKey="TESSIE_VIN" label="Vehicle VIN" placeholder="5YJ3E1EA4JF000001" error={errorFor("TESSIE_VIN")} />
        </>
      )}
      {current === "webhook" && (
        <TextRow settingKey="KEEP_AWAKE_WEBHOOK_URL" label="Webhook URL" placeholder="http://homeassistant.local/api/webhook/..." secret
          error={errorFor("KEEP_AWAKE_WEBHOOK_URL")} />
      )}
      {current !== "none" && (
        <SettingRow settingKey="SENTRY_CASE" label="Sentry Mode"
          below={errorFor("SENTRY_CASE") && <RowError>{errorFor("SENTRY_CASE")}</RowError>}>
          <SelectMenu label="Sentry Mode" value={sentryCase.value} options={sentryCaseOptions(current)} align="end"
            disabled={!sentryCase.ready} onChange={sentryCase.set} />
        </SettingRow>
      )}
    </>
  )
}

const WEB_APP_OPTIONS = [
  { value: "", label: "Off" },
  { value: "manual", label: "Start manually" },
  { value: "auto", label: "While browsing" },
]

/** Keeping the car awake while this web app is open: the app's own preference. */
export function WebAppKeepAwakeRow() {
  const { mode, updateMode, pending, error, reloadPreferences } = useKeepAwake()
  return (
    <SettingRow id="car-web-keep-awake" label="While using this web app"
      below={error && (
        <div className="flex items-center gap-2">
          <RowError>{error}</RowError>
          {mode === null && <RowButton onClick={() => void reloadPreferences()}>Retry</RowButton>}
        </div>
      )}>
      <SelectMenu label="While using this web app" value={mode ?? ""} options={WEB_APP_OPTIONS} align="end"
        disabled={pending || mode === null} onChange={(next) => void updateMode(next)} />
    </SettingRow>
  )
}
