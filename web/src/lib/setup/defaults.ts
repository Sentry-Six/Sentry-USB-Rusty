import { HOME_ASSISTANT_SETTING } from "./homeAssistant"
import type { SetupFormData } from "./types"

/**
 * What the setup wizard shows pre-selected for settings the config file
 * does not hold yet. The wizard saves them with everything else, so an
 * untouched default still reaches the file.
 */
export const WIZARD_DEFAULTS: SetupFormData = {
  CAM_SIZE: "40",
  ARCHIVE_SYSTEM: "cifs",
  TEMPERATURE_UNIT: "C",
  ARCHIVE_SAVEDCLIPS: "true",
  ARCHIVE_SENTRYCLIPS: "true",
  ARCHIVE_RECENTCLIPS: "true",
  ARCHIVE_RECENTCLIPS_DRIVING_ONLY: "false",
  ARCHIVE_TRACKMODECLIPS: "true",
  DRIVE_MAP_ENABLED: "true",
  DRIVE_MAP_WHILE_AWAY: "true",
  DRIVE_MAP_UNIT: "mi",
  TEMPERATURE_POSTARCHIVE: "true",
  USE_EXFAT: "true",
  RTC_BATTERY_ENABLED: "false",
  RTC_TRICKLE_CHARGE: "false",
  // On unless the config turns it off, as the Pi reads it.
  [HOME_ASSISTANT_SETTING]: "true",
}

/** What the wizard starts from: a device's own settings when it has them, the defaults on a new one. */
export function wizardStart(initialData?: SetupFormData): SetupFormData {
  return initialData ? { ...initialData } : { ...WIZARD_DEFAULTS }
}
