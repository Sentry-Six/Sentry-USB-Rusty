import type { SearchRow } from "@/lib/settings/search"

export const rows: SearchRow[] = [
  {
    id: "home-assistant", label: "Let Home Assistant read this Sentry USB",
    hint: "It can't see the car's location.", group: "Home Assistant", keywords: "integration ha",
  },
  { id: "home-assistant-charging", label: "Control charging", hint: "Limit, current, port, start and stop", group: "Home Assistant", keywords: "ha permission charge limit amps charge port" },
  { id: "home-assistant-climate", label: "Control climate", hint: "On, off and temperature", group: "Home Assistant", keywords: "ha permission preheat precondition hvac" },
  { id: "home-assistant-sentry", label: "Control Sentry Mode", group: "Home Assistant", keywords: "ha permission sentry" },
  { id: "home-assistant-connections", label: "Connections", group: "Home Assistant", keywords: "revoke signed in" },
  { id: "community-wraps", label: "Wraps & License Plates", group: "Community", keywords: "community features tab" },
  { id: "community-chimes", label: "Lock Chimes", group: "Community", keywords: "community features sounds lock sound" },
]
