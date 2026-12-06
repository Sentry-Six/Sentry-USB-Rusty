import { useEffect, useState, type ReactNode } from "react"
import type { PiStatus } from "@/lib/api"
import { formatTemp, formatUptime } from "@/lib/utils"
import { Facts } from "./parts"

/** Where the USB drives stand with the car, as the dashboard reads it. */
function usbToCar(status: PiStatus): string {
  if (status.drives_active !== "yes") return "Disconnected"
  if (status.udc_state && status.udc_state !== "configured") return "Waiting for car"
  return "Connected"
}

/** The facts about this Pi: board, name, version, uptime and its readings. */
export function PiFacts({ status, hostname, version, systemTempF }: {
  status: PiStatus | null
  hostname: string | null
  version: string | null
  systemTempF: boolean
}) {
  // Counts seconds between status polls so the uptime moves like a clock,
  // starting again from each new reply.
  const [tick, setTick] = useState<{ since: PiStatus | null; seconds: number }>({ since: null, seconds: 0 })
  useEffect(() => {
    const id = setInterval(() => setTick((current) => ({ since: current.since, seconds: current.seconds + 1 })), 1000)
    return () => clearInterval(id)
  }, [])
  if (tick.since !== status) setTick({ since: status, seconds: 0 })

  const items: [string, ReactNode][] = []
  if (status?.sbc_model) items.push(["Board", status.sbc_model])
  if (hostname) items.push(["Hostname", <span className="t-mono">{hostname}</span>])
  items.push(["Version", <span className="t-mono">{version ?? "…"}</span>])
  const uptime = status ? parseFloat(status.uptime) + tick.seconds : NaN
  if (uptime > 0) items.push(["Uptime", formatUptime(uptime)])
  if (status) {
    const milli = parseInt(status.cpu_temp)
    items.push(["CPU", milli > 0 ? formatTemp(milli, systemTempF) : "N/A"])
    if (status.fan_speed) items.push(["Fan", `${status.fan_speed} RPM`])
    const volts = status.supply_voltage
    if (typeof volts === "number" && Number.isFinite(volts) && volts > 0) items.push(["Supply", `${volts.toFixed(2)} V`])
    items.push(["USB to car", usbToCar(status)])
  }
  return <Facts items={items} />
}
