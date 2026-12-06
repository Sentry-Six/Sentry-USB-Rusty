import { SETTINGS_META } from "@/lib/settings/meta"
import type { SetupFormData } from "@/lib/setup/types"
import { keepAwakeError } from "@/lib/setup/validation"

/** The methods in the wizard's order, named as the pending-changes list names them. */
export const METHOD_OPTIONS = ["ble", "teslafi", "tessie", "webhook", "none"].map((value) => ({
  value,
  label: SETTINGS_META._KEEP_AWAKE_METHOD.values?.[value] ?? value,
}))

/**
 * What choosing a method stages: the wizard's own batch (KeepAwakeStep's
 * setMethod), so the review and the setup run see exactly what the wizard
 * would send. TESLA_BLE_VIN is left alone; Bluetooth car data may use it.
 * Case 3 is not offered for TeslaFi, so a Case 3 choice is cleared when
 * TeslaFi is picked and the required-choice message shows instead.
 */
export function methodPatch(method: string, data: SetupFormData): SetupFormData {
  const patch: SetupFormData = {
    _KEEP_AWAKE_METHOD: method,
    BLE_KEEP_AWAKE_ENABLED: method === "ble" ? "yes" : "no",
    TESLAFI_API_TOKEN: method === "teslafi" ? (data.TESLAFI_API_TOKEN || "") : "",
    TESSIE_API_TOKEN: method === "tessie" ? (data.TESSIE_API_TOKEN || "") : "",
    TESSIE_VIN: method === "tessie" ? (data.TESSIE_VIN || "") : "",
    KEEP_AWAKE_WEBHOOK_URL: method === "webhook" ? (data.KEEP_AWAKE_WEBHOOK_URL || "") : "",
  }
  if (method === "teslafi" && data.SENTRY_CASE === "3") patch.SENTRY_CASE = ""
  return patch
}

/** Sentry Mode choices; Case 3 is unavailable for TeslaFi, as in the wizard. */
export function sentryCaseOptions(method: string) {
  return [
    { value: "1", label: SETTINGS_META.SENTRY_CASE.values?.["1"] ?? "1" },
    { value: "3", label: SETTINGS_META.SENTRY_CASE.values?.["3"] ?? "3", disabled: method === "teslafi" },
  ]
}

/** The row a keep-awake error belongs under (`_KEEP_AWAKE_METHOD` for the Bluetooth VIN). */
export type KeepAwakeField =
  | "_KEEP_AWAKE_METHOD" | "TESLAFI_API_TOKEN" | "TESSIE_API_TOKEN" | "TESSIE_VIN" | "KEEP_AWAKE_WEBHOOK_URL" | "SENTRY_CASE"

const FIELD_OF: Record<string, KeepAwakeField> = {
  "Vehicle VIN is required for Bluetooth LE.": "_KEEP_AWAKE_METHOD",
  "TeslaFi API Token is required.": "TESLAFI_API_TOKEN",
  "Tessie API Token is required.": "TESSIE_API_TOKEN",
  "Vehicle VIN is required for Tessie.": "TESSIE_VIN",
  "Webhook URL is required.": "KEEP_AWAKE_WEBHOOK_URL",
  "Webhook URL must start with http:// or https://.": "KEEP_AWAKE_WEBHOOK_URL",
  "Sentry Mode behavior must be selected.": "SENTRY_CASE",
}

/** The step's inline message for a missing Sentry Mode choice. */
export const SENTRY_CASE_REQUIRED = "Select a Sentry Mode behavior above to continue."

/**
 * The wizard's keep-awake check, placed under the row it is about. The
 * missing Sentry Mode choice reads as the step shows it inline.
 */
export function keepAwakeFieldError(data: SetupFormData): { field: KeepAwakeField; message: string } | null {
  const message = keepAwakeError(data)
  if (!message) return null
  const field = FIELD_OF[message] ?? "_KEEP_AWAKE_METHOD"
  return { field, message: field === "SENTRY_CASE" ? SENTRY_CASE_REQUIRED : message }
}
