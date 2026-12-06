import { lazy, Suspense } from "react"
import type { DeviceTools } from "./useDeviceTools"

// Only mounted while open, so their bundles wait until then.
const HealthCheckModal = lazy(() => import("@/components/settings/sections/HealthCheckModal").then(m => ({ default: m.HealthCheckModal })))
const SpeedTestModal = lazy(() => import("@/components/settings/sections/SpeedTestModal").then(m => ({ default: m.SpeedTestModal })))

/** The health check and speed test dialogs, while open. */
export function DeviceModals({ tools }: { tools: DeviceTools }) {
  return (
    <>
      {tools.healthOpen && <Suspense fallback={null}><HealthCheckModal onClose={tools.closeHealth} /></Suspense>}
      {tools.speedOpen && <Suspense fallback={null}><SpeedTestModal onClose={tools.closeSpeed} /></Suspense>}
    </>
  )
}
