/** The nine Settings areas, in the order the page lists them. The id is what `?area=` holds. */
export const AREA_IDS = [
  "footage", "car", "network", "notifications", "integrations", "display", "updates", "security", "system",
] as const

export type AreaId = (typeof AREA_IDS)[number]

export const AREA_NAMES: Record<AreaId, string> = {
  footage: "Footage & archive",
  car: "Car",
  network: "Network & remote access",
  notifications: "Notifications",
  integrations: "Integrations",
  display: "Display & units",
  updates: "Updates",
  security: "Security & privacy",
  system: "System & maintenance",
}

/** The area a wide screen shows when the link names none. */
export const DEFAULT_AREA: AreaId = "footage"

export function isAreaId(value: string | null | undefined): value is AreaId {
  return !!value && (AREA_IDS as readonly string[]).includes(value)
}

/**
 * Where links to the old Settings tabs land. A tab's cards are now spread
 * over several areas, so each goes to the one that took most of them.
 */
const TAB_AREAS: Record<string, AreaId> = {
  "Device": "updates",
  "Car & Network": "network",
  "Community": "integrations",
  "Notifications & Community": "integrations",
  "System": "system",
}

/** The area an old `?tab=` link stands for, if it names a tab. */
export function areaForTab(tab: string | null | undefined): AreaId | null {
  return tab ? TAB_AREAS[tab] ?? null : null
}

/**
 * The area a Settings link asks for: `?area=` when it names one, else the
 * old `?tab=`. `null` when the link names neither.
 */
export function areaFromParams(params: URLSearchParams): AreaId | null {
  const area = params.get("area")
  return isAreaId(area) ? area : areaForTab(params.get("tab"))
}

/** Where a setting lives in Settings: an area, and a row in it to scroll to. */
export interface SettingsTarget {
  area: AreaId | null
  row?: string
}

/**
 * Where an old `?wizard=<step>` link lands now that the wizard is only for
 * first setup: the area (and row) holding that step's settings.
 */
const WIZARD_STEP_TARGETS: Record<string, SettingsTarget> = {
  welcome: { area: "system", row: "backup_location" },
  network: { area: "network" },
  storage: { area: "footage", row: "CAM_SIZE" },
  archive: { area: "footage", row: "ARCHIVE_SYSTEM" },
  keepawake: { area: "car", row: "car-keep-awake-method" },
  notifications: { area: "notifications" },
  community: { area: "integrations", row: "community-wraps" },
  privacy: { area: "security", row: "analytics_opt_in" },
  security: { area: "security", row: "WEB_USERNAME" },
  advanced: { area: "system" },
  review: { area: null },
}

/** The place an old wizard-step link stands for; Settings itself for a step it does not know. */
export function wizardStepTarget(step: string | null | undefined): SettingsTarget {
  return (step && WIZARD_STEP_TARGETS[step]) || { area: null }
}

/** A link to a place in Settings. */
export function settingsHref(target: SettingsTarget): string {
  const params = new URLSearchParams()
  if (target.area) params.set("area", target.area)
  if (target.area && target.row) params.set("row", target.row)
  const query = params.toString()
  return query ? `/settings?${query}` : "/settings"
}
