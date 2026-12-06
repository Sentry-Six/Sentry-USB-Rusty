import type { SearchRow } from "@/lib/settings/search"

export const rows: SearchRow[] = [
  {
    id: "home-assistant", label: "Let Home Assistant read this Sentry USB",
    hint: "It can't see the car's location or control anything.", group: "Home Assistant", keywords: "integration ha",
  },
  { id: "home-assistant-connections", label: "Connections", group: "Home Assistant", keywords: "revoke signed in" },
  { id: "community-wraps", label: "Wraps & License Plates", group: "Community", keywords: "community features tab" },
  { id: "community-chimes", label: "Lock Chimes", group: "Community", keywords: "community features sounds lock sound" },
]
