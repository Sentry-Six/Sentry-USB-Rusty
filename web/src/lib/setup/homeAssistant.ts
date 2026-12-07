/** The sentryusb.conf setting behind the wizard's Home Assistant toggle. */
export const HOME_ASSISTANT_SETTING = "HOME_ASSISTANT_ENABLED"

/** Shown under the toggle. */
export const HOME_ASSISTANT_HINT =
  "Lets Home Assistant read this Sentry USB's status: battery, charging, temperatures, " +
  "tire pressures, archive and storage. It can't see the car's location, and it can't control the car unless you allow it in Settings."

/**
 * Whether the setting leaves the integration on. It is on unless the config
 * says otherwise, as the Pi reads it: unset and empty are on.
 */
export function homeAssistantEnabled(data: Record<string, string | undefined>): boolean {
  const value = (data[HOME_ASSISTANT_SETTING] ?? "").trim().toLowerCase()
  return !["false", "no", "off", "0"].includes(value)
}
