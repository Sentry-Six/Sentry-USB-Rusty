import { lazy, type ComponentType, type LazyExoticComponent } from "react"
import {
  ArchiveIcon, DirectionsCarIcon, DownloadIcon, ElectricalServicesIcon, LockIcon, MemoryIcon, NotificationsIcon,
  StraightenIcon, WifiIcon,
} from "@/components/icons"
import type { Halo } from "@/components/ui/StatusTile"
import { AREA_NAMES, type AreaId } from "@/lib/settings/areas"
import type { SearchRow } from "@/lib/settings/search"
import { rows as carRows } from "./areas/car.rows"
import { rows as displayRows } from "./areas/display.rows"
import { rows as footageRows } from "./areas/footage.rows"
import { rows as integrationsRows } from "./areas/integrations.rows"
import { rows as networkRows } from "./areas/network.rows"
import { rows as notificationsRows } from "./areas/notifications.rows"
import { rows as securityRows } from "./areas/security.rows"
import { rows as systemRows } from "./areas/system.rows"
import { rows as updatesRows } from "./areas/updates.rows"

/**
 * One Settings area. Its `rows` file is plain data and is loaded with the
 * page, so search covers every area at once; its `Component` is only
 * loaded when the area is opened or search finds one of its rows.
 */
export interface AreaDef {
  id: AreaId
  name: string
  icon: ComponentType<{ className?: string }>
  halo: Halo
  /** Every row the area can show, for search. Kept beside the component. */
  rows: SearchRow[]
  Component: LazyExoticComponent<ComponentType>
}

function area(
  id: AreaId, icon: AreaDef["icon"], halo: Halo, rows: SearchRow[], load: () => Promise<{ default: ComponentType }>,
): AreaDef {
  return { id, name: AREA_NAMES[id], icon, halo, rows, Component: lazy(load) }
}

/** The nine areas, in the page's order. */
export const AREAS: AreaDef[] = [
  area("footage", ArchiveIcon, "accent", footageRows, () => import("./areas/FootageArea")),
  area("car", DirectionsCarIcon, "blue", carRows, () => import("./areas/CarArea")),
  area("network", WifiIcon, "violet", networkRows, () => import("./areas/NetworkArea")),
  area("notifications", NotificationsIcon, "amber", notificationsRows, () => import("./areas/NotificationsArea")),
  area("integrations", ElectricalServicesIcon, "rose", integrationsRows, () => import("./areas/IntegrationsArea")),
  area("display", StraightenIcon, "violet", displayRows, () => import("./areas/DisplayArea")),
  area("updates", DownloadIcon, "accent", updatesRows, () => import("./areas/UpdatesArea")),
  area("security", LockIcon, "slate", securityRows, () => import("./areas/SecurityArea")),
  area("system", MemoryIcon, "slate", systemRows, () => import("./areas/SystemArea")),
]

export function areaDef(id: AreaId): AreaDef {
  return AREAS.find((candidate) => candidate.id === id) ?? AREAS[0]
}
