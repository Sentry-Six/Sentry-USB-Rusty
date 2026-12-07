import { useEffect, useState, type ComponentType } from "react"
import { activeConfig } from "@/lib/settings/configDraft"
import type { SetupFormData } from "@/lib/setup/types"
import { SetupWizard } from "./SetupWizard"

interface DeviceSetupWizardProps {
  onClose: () => void
  Wizard?: ComponentType<{ initialData?: SetupFormData; onClose: () => void }>
}

/** The setup wizard started from this device's saved settings, so every change is compared with them. */
export function DeviceSetupWizard({ onClose, Wizard = SetupWizard }: DeviceSetupWizardProps) {
  const [config, setConfig] = useState<SetupFormData | "loading" | "failed">("loading")
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    fetch("/api/setup/config", { cache: "no-store" })
      .then(async (response) => {
        const body: unknown = response.ok ? await response.json() : null
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("config read failed")
        return activeConfig(body)
      })
      .then(
        (data) => { if (!cancelled) setConfig(data) },
        () => { if (!cancelled) setConfig("failed") },
      )
    return () => { cancelled = true }
  }, [attempt])

  if (config === "loading") {
    return (
      <div className="flex h-screen items-center justify-center">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-blue-500 border-t-transparent" />
      </div>
    )
  }
  if (config === "failed") {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-4 text-center">
        <p role="alert" className="text-sm text-slate-400">
          Couldn't read this device's settings. Setup needs them before it opens.
        </p>
        <button
          onClick={() => { setConfig("loading"); setAttempt((n) => n + 1) }}
          className="rounded-lg bg-blue-500/15 px-4 py-2 text-sm font-medium text-blue-400 transition-colors hover:bg-blue-500/25"
        >
          Retry
        </button>
      </div>
    )
  }
  return <Wizard initialData={{ USE_EXFAT: "false", ARCHIVE_SYSTEM: "none", ...config }} onClose={onClose} />
}
