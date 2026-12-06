import type { SearchRow } from "@/lib/settings/search"

export const rows: SearchRow[] = [
  { id: "WEB_USERNAME", label: "Username", hint: "Leave empty to disable web auth", group: "Web login", keywords: "web login auth sign in user" },
  { id: "WEB_PASSWORD", label: "Password", group: "Web login", keywords: "web login auth sign in" },
  { id: "analytics_opt_in", label: "Device counting", group: "Privacy", keywords: "analytics reporting telemetry" },
  { id: "data-we-send", label: "Data we send", group: "Privacy", keywords: "privacy flows sentry cloud support wraps push" },
  { id: "legal", label: "Terms of Service and Privacy Policy", group: "Privacy", keywords: "legal terms privacy policy" },
]
