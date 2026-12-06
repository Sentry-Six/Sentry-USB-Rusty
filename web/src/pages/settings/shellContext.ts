import { createContext, useContext } from "react"
import type { PiStatus } from "@/lib/api"

/** What the Settings page shares with its areas. */
export interface SettingsShell {
  /** `GET /api/status`, read again every few seconds. `null` until the first reply. */
  status: PiStatus | null
  /** Reads the status now, after an action that changes it. */
  refreshStatus: () => Promise<void>
  /** The installed version; `null` while loading. */
  version: string | null
  /** The device hostname from the config, when one is set. */
  hostname: string | null
  /**
   * Starts a setup run now, applying what is on the Pi (and anything
   * staged). For settings saved but not yet applied, as after a restore.
   */
  runSetup: () => void
  /** A setup run is being started or checked. */
  setupBusy: boolean
  /** A support link asked for the Travel Mode dialog (`?travel=1`). */
  travelModeRequested: boolean
  /** The Travel Mode dialog was closed: drops the request from the link. */
  clearTravelModeRequest: () => void
}

export const SettingsShellContext = createContext<SettingsShell | null>(null)

export function useSettingsShell(): SettingsShell {
  const shell = useContext(SettingsShellContext)
  if (!shell) throw new Error("useSettingsShell must be used inside the Settings page")
  return shell
}
