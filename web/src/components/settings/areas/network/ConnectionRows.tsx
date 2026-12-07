import type { ReactNode } from "react"
import { useState } from "react"
import { RowError, SettingRow } from "@/components/settings/rows/SettingsRows"
import { Pill } from "@/components/ui/Pill"
import { Row } from "@/components/ui/StatusTile"
import type { PiStatus } from "@/lib/api"
import { useSetting } from "@/lib/settings/configDraft"
import { fieldClass } from "./fieldStyles"

type Adapter = NonNullable<PiStatus["wifi_adapters"]>[number]

function Details({ children }: { children: ReactNode }) {
  return <div className="grid gap-x-6 gap-y-0.5 sm:grid-cols-2">{children}</div>
}

function AdapterDetails({ adapter }: { adapter: Adapter }) {
  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <span className="t-xs font-medium text-slate-300">
          {adapter.device === "wlan0" ? "Internal Wi-Fi" : "USB Wi-Fi"} ({adapter.device})
        </span>
        <Pill kind={adapter.connected ? "accent" : "slate"}>{adapter.connected ? "Connected" : "Not connected"}</Pill>
      </div>
      {adapter.connected && (
        <Details>
          <Row label="Network" value={adapter.ssid || "—"} />
          <Row label="IP" value={<span className="t-mono">{adapter.ip || "—"}</span>} />
          <Row label="Signal" value={adapter.signal_dbm != null ? `${adapter.signal_dbm} dBm` : adapter.strength || "—"} />
          {adapter.band && <Row label="Band" value={adapter.band} />}
          {adapter.channel != null && <Row label="Channel" value={adapter.channel} />}
        </Details>
      )}
    </div>
  )
}

/** Wi-Fi: every adapter the Pi reports and what it is connected to. */
export function WifiRow({ status }: { status: PiStatus | null }) {
  const adapters = status?.wifi_adapters
  const connected = adapters ? adapters.some((adapter) => adapter.connected) : !!status?.wifi_ssid
  let below: ReactNode = null
  if (adapters?.length) {
    below = <div className="space-y-3">{adapters.map((adapter) => <AdapterDetails key={adapter.device} adapter={adapter} />)}</div>
  } else if (connected && status) {
    below = (
      <Details>
        <Row label="Network" value={status.wifi_ssid} />
        <Row label="IP" value={<span className="t-mono">{status.wifi_ip || "—"}</span>} />
        {status.wifi_strength && <Row label="Signal" value={status.wifi_strength} />}
      </Details>
    )
  }
  return (
    <SettingRow id="wifi" label="Wi-Fi" hint="WiFi is configured during SD card imaging" below={below}>
      {/* Each adapter listed below says whether it is connected. */}
      {status && !adapters?.length && <Pill kind={connected ? "accent" : "slate"}>{connected ? "Connected" : "Not connected"}</Pill>}
    </SettingRow>
  )
}

/** Ethernet: the link and its address. */
export function EthernetRow({ status }: { status: PiStatus | null }) {
  const connected = !!status?.ether_speed && status.ether_speed !== "Unknown!"
  return (
    <SettingRow id="ethernet" label="Ethernet"
      below={connected && status && (
        <Details>
          <Row label="IP" value={<span className="t-mono">{status.ether_ip || "—"}</span>} />
          <Row label="Link" value={status.ether_speed} />
        </Details>
      )}>
      {status && (connected
        ? <Pill kind="accent">{status.ether_speed}</Pill>
        : <span className="t-xs">Not connected</span>)}
    </SettingRow>
  )
}

/** A name the Pi can take: letters, digits and hyphens, no hyphen at either end. */
function validHostname(name: string): boolean {
  return /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(name)
}

/**
 * The name the Pi answers to on the network, as `<name>.local`. Saved when
 * the box is left, and the Pi takes the name at once, so this page then
 * lives at the new address.
 */
export function HostnameRow() {
  const hostname = useSetting("SENTRYUSB_HOSTNAME")
  const [typing, setTyping] = useState<string | null>(null)
  /** The name this page just gave the Pi. */
  const [renamed, setRenamed] = useState<string | null>(null)
  const shown = typing ?? hostname.value
  const bad = typing !== null && typing !== "" && !validHostname(typing)

  function commit() {
    if (typing === null) return
    const next = typing.trim()
    setTyping(null)
    // An empty or invalid name is dropped: the box goes back to the saved one.
    if (!validHostname(next) || next === hostname.value) return
    hostname.set(next)
    setRenamed(next)
  }

  return (
    <SettingRow id="hostname" settingKey="SENTRYUSB_HOSTNAME" label="Device hostname"
      below={bad ? <RowError>Letters, numbers and hyphens only.</RowError>
        : renamed && renamed === hostname.saved && (
          <p className="t-sm text-slate-600">
            Now at <a className="text-blue-400 hover:text-blue-300" href={`http://${renamed}.local`}>{renamed}.local</a>
          </p>
        )}>
      <span className="flex items-center gap-1.5">
        <input type="text" aria-label="Device hostname" value={shown} placeholder="sentryusb" disabled={!hostname.ready}
          autoComplete="off" spellCheck={false} aria-invalid={bad || undefined}
          onChange={(event) => setTyping(event.target.value)} onBlur={commit}
          onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur() }}
          className={fieldClass(bad, "w-[160px]")} />
        <span className="t-xs">.local</span>
      </span>
    </SettingRow>
  )
}
