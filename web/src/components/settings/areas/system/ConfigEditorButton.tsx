import { lazy, Suspense, useState } from "react"
import { RowButton } from "@/components/settings/rows/SettingsRows"
import type { RawConfigEntry } from "@/components/settings/sections/RawConfigEditor"
import { configDraft } from "@/lib/settings/configDraft"

// Only mounted while open, so its bundle waits until then.
const RawConfigEditor = lazy(() => import("@/components/settings/sections/RawConfigEditor").then(m => ({ default: m.RawConfigEditor })))

/** Opens the key-by-key editor for sentryusb.conf. */
export function ConfigEditorButton() {
  const [rawConfig, setRawConfig] = useState<Record<string, RawConfigEntry> | null>(null)

  async function open() {
    try {
      // Never from the browser cache: the editor saves back what it was given.
      const response = await fetch("/api/setup/config", { cache: "no-store" })
      if (!response.ok) return
      setRawConfig(await response.json())
    } catch {
      /* ignore */
    }
  }

  return (
    <>
      <RowButton onClick={() => { void open() }}>Open editor</RowButton>
      {rawConfig && (
        <Suspense fallback={null}>
          <RawConfigEditor config={rawConfig} onClose={() => {
            setRawConfig(null)
            // The editor saves the file itself, so read it again.
            void configDraft.load()
          }} />
        </Suspense>
      )}
    </>
  )
}
