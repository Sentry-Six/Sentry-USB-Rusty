import { lazy, Suspense, useState } from "react"
import CloudPairingSection from "@/components/CloudPairingSection"
import { AwayModeRows } from "@/components/settings/areas/network/AwayModeRows"
import { EthernetRow, HostnameRow, WifiRow } from "@/components/settings/areas/network/ConnectionRows"
import { HotspotRows } from "@/components/settings/areas/network/HotspotRows"
import { TravelModeRows } from "@/components/settings/areas/network/TravelModeRows"
import { AreaActions, RowButton, SettingsBlock, SettingsGroup } from "@/components/settings/rows/SettingsRows"
import { useSettingsShell } from "../shellContext"

const SpeedTestModal = lazy(() => import("@/components/settings/sections/SpeedTestModal").then((m) => ({ default: m.SpeedTestModal })))

export default function NetworkArea() {
  const { status, travelModeRequested, clearTravelModeRequest } = useSettingsShell()
  const [speedOpen, setSpeedOpen] = useState(false)
  return (
    <>
      <AreaActions>
        <RowButton onClick={() => setSpeedOpen(true)}>Speed test</RowButton>
      </AreaActions>
      {speedOpen && (
        <Suspense fallback={null}>
          <SpeedTestModal onClose={() => setSpeedOpen(false)} />
        </Suspense>
      )}

      <SettingsGroup title="Connection">
        <WifiRow status={status} />
        <EthernetRow status={status} />
        <HostnameRow />
      </SettingsGroup>

      <SettingsGroup title="Hotspot">
        <HotspotRows />
      </SettingsGroup>

      <SettingsGroup title="Away Mode">
        <AwayModeRows />
        <TravelModeRows requested={travelModeRequested} onRequestHandled={clearTravelModeRequest} />
      </SettingsGroup>

      <SettingsGroup title="Sentry Cloud">
        <SettingsBlock id="sentry-cloud">
          {/* The pairing card, drawn flat inside the group's box. */}
          <div className="[&_.glass-card]:rounded-none [&_.glass-card]:border-0 [&_.glass-card]:bg-none [&_.glass-card]:shadow-none">
            <CloudPairingSection />
          </div>
        </SettingsBlock>
      </SettingsGroup>
    </>
  )
}
