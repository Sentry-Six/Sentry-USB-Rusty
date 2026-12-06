import type { SearchRow } from "@/lib/settings/search"

export const rows: SearchRow[] = [
  { id: "wifi", label: "Wi-Fi", hint: "WiFi is configured during SD card imaging", group: "Connection", keywords: "wifi wireless ssid signal ip band channel adapter" },
  { id: "ethernet", label: "Ethernet", group: "Connection", keywords: "lan wired link ip" },
  { id: "hostname", label: "Device hostname", group: "Connection", keywords: "hostname name local mdns sentryusb.local" },
  { id: "hotspot", label: "WiFi access point", group: "Hotspot", keywords: "ap hotspot" },
  { id: "hotspot-name", label: "Name", group: "Hotspot", keywords: "access point ssid" },
  { id: "hotspot-password", label: "Password", hint: "Must be at least 8 characters", group: "Hotspot", keywords: "access point" },
  { id: "hotspot-ip", label: "IP address", group: "Hotspot", keywords: "access point address" },
  { id: "away-mode", label: "Mode", group: "Away Mode", keywords: "manual automatic hotspot" },
  { id: "away-mode-timer", label: "Turn on for", group: "Away Mode", keywords: "duration timer hours custom enable disable" },
  { id: "away-mode-home", label: "Home area", group: "Away Mode", keywords: "geofence home location map automatic ble" },
  { id: "away-mode-access-point", label: "Access point", group: "Away Mode", keywords: "ssid ip hotspot" },
  { id: "travel-mode", label: "Travel Mode", group: "Away Mode", keywords: "road trip travel router vpn" },
  { id: "travel-snapshots", label: "How often to take snapshots", group: "Away Mode", keywords: "travel mode half interval" },
  { id: "travel-fast-retry", label: "Retry quickly after failures", group: "Away Mode", keywords: "travel mode starlink" },
  { id: "sentry-cloud", label: "Sentry Cloud", group: "Sentry Cloud", keywords: "sentrycloud pair unpair sync upload code" },
]
