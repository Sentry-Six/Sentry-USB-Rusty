// Writing sentryusb.conf to this computer (the reader is lib/setup/confFile.ts).

/**
 * Downloads the Pi's configuration as sentryusb.conf. Preferences are
 * listed as comments, so the file stays safe to source.
 */
export async function downloadConfFile(version: string | null, hostname: string | null): Promise<void> {
  const [configRes, prefsRes] = await Promise.all([
    fetch("/api/setup/config", { cache: "no-store" }),
    fetch("/api/config/preference", { cache: "no-store" }),
  ])
  if (!configRes.ok) throw new Error("Failed to read config")
  const config = (await configRes.json()) as Record<string, { value: string; active: boolean }>
  const prefs = prefsRes.ok ? ((await prefsRes.json()) as Record<string, unknown>) : {}

  const escape = (s: string) => (s ?? "").replace(/'/g, "'\\''")
  let content = ""
  content += `# sentryusb.conf — exported from Sentry USB UI\n`
  content += `# Exported:  ${new Date().toISOString()}\n`
  content += `# Hostname:  ${hostname || "sentryusb"}\n`
  content += `# Version:   ${version || "unknown"}\n`
  content += `#\n`
  content += `# This file is bash-sourceable. Active settings are 'export' lines;\n`
  content += `# inactive/default values are commented out for reference.\n`
  content += `\n`
  content += `# === Setup configuration ===\n`
  for (const key of Object.keys(config).sort()) {
    const entry = config[key]
    content += `${entry.active ? "" : "# "}export ${key}='${escape(entry.value ?? "")}'\n`
  }

  const prefKeys = Object.keys(prefs).sort()
  if (prefKeys.length > 0) {
    content += `\n`
    content += `# === Web UI preferences (Sentry USB Rusty) ===\n`
    content += `# Managed via the web UI; stored in /mutable/.sentryusb_preferences.json.\n`
    content += `# Listed here for export completeness — these are NOT sourced by bash.\n`
    for (const key of prefKeys) content += `# preference: ${key} = ${JSON.stringify(prefs[key])}\n`
  }

  const url = URL.createObjectURL(new Blob([content], { type: "text/plain" }))
  const link = document.createElement("a")
  link.href = url
  link.download = "sentryusb.conf"
  link.click()
  URL.revokeObjectURL(url)
}
