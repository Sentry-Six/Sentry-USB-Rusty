import { useState, useCallback, useEffect, useRef } from "react"
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ProgressActivityIcon,
  WarningIcon,
} from "@/components/icons"
import { cn } from "@/lib/utils"
import { applySetup } from "@/lib/setup/apply"
import { WIZARD_DEFAULTS } from "@/lib/setup/defaults"
import { detectDestructiveChanges, revertDestructiveChanges, type DestructiveChange } from "@/lib/setup/destructive"
import type { SetupFormData } from "@/lib/setup/types"
import { useSetupMonitor } from "@/lib/setup/useSetupMonitor"
import { getStepError } from "@/lib/setup/validation"
import { SelectMenu } from "@/components/ui/SelectMenu"
import { DialogLayer } from "@/components/ui/Modal"
import { SetupRunScreen } from "./SetupRunScreen"
import { WelcomeStep } from "./steps/WelcomeStep"
import { PrivacyStep } from "./steps/PrivacyStep"
import { NetworkStep } from "./steps/NetworkStep"
import { StorageStep } from "./steps/StorageStep"
import { CommunityStep } from "./steps/CommunityStep"
import { ArchiveStep } from "./steps/ArchiveStep"
import { KeepAwakeStep } from "./steps/KeepAwakeStep"
import { NotificationsStep } from "./steps/NotificationsStep"
import { SecurityStep } from "./steps/SecurityStep"
import { AdvancedStep } from "./steps/AdvancedStep"
import { ReviewStep } from "./steps/ReviewStep"

export type { SetupFormData }

interface StepDef {
  id: string
  title: string
  component: React.ComponentType<StepProps>
}

export interface StepProps {
  data: SetupFormData
  onChange: (key: string, value: string) => void
  onBatchChange: (updates: Record<string, string>) => void
  setupAlreadyFinished: boolean
  setupStatusKnown?: boolean
  registerBeforeContinue?: (callback: (() => Promise<boolean>) | null) => void
}

const steps: StepDef[] = [
  { id: "welcome", title: "Welcome", component: WelcomeStep },
  // Privacy disclosure runs right after Welcome so the user sees what's
  // sent before anything outbound happens during setup (Art. 13 timing).
  { id: "privacy", title: "Privacy", component: PrivacyStep },
  { id: "network", title: "Network", component: NetworkStep },
  { id: "storage", title: "Storage", component: StorageStep },
  { id: "community", title: "Community", component: CommunityStep },
  { id: "archive", title: "Archive", component: ArchiveStep },
  { id: "keepawake", title: "Keep Awake", component: KeepAwakeStep },
  { id: "notifications", title: "Notifications", component: NotificationsStep },
  { id: "security", title: "Security", component: SecurityStep },
  { id: "advanced", title: "Advanced", component: AdvancedStep },
  { id: "review", title: "Review", component: ReviewStep },
]

interface SetupWizardProps {
  initialData?: SetupFormData
  initialStepId?: string
  onClose: () => void
}

export function SetupWizard({ initialData, initialStepId, onClose }: SetupWizardProps) {
  const [currentStep, setCurrentStep] = useState(() => {
    const requested = steps.findIndex((step) => step.id === initialStepId)
    return requested >= 0 ? requested : 0
  })
  // Defaults for fields that appear pre-selected in the UI but may not exist
  // in the config file yet. Without this, untouched defaults never get saved.
  const [formData, setFormData] = useState<SetupFormData>({ ...WIZARD_DEFAULTS, ...(initialData ?? {}) })
  // Mirror formData into a ref so handleApply can read the latest value
  // after forcing a blur on the active input — the blur-triggered
  // onChange schedules a setState, and the ref is updated post-render
  // so we can read the committed value before kicking off doApply.
  const formDataRef = useRef<SetupFormData>(formData)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const { phase, setupMessage, deviceIp, markApplying, markRunning, reset } = useSetupMonitor()
  // Snapshot of the config as it was when the wizard opened (for detecting destructive changes)
  const originalDataRef = useRef<SetupFormData | undefined>(initialData)
  const [destructiveWarning, setDestructiveWarning] = useState<DestructiveChange[] | null>(null)
  // Tracks whether the user restored from a backup (affects warning dialog wording)
  const [isRestoreFlow, setIsRestoreFlow] = useState(false)
  // True when SENTRYUSB_SETUP_FINISHED exists on disk — i.e. the user is
  // re-running the wizard against an already-set-up system. Used to
  // (a) show a green "data preserved" banner when no destructive change
  // is staged, and (b) phrase apply-time copy as a re-configuration
  // rather than a fresh install.
  const [setupAlreadyFinished, setSetupAlreadyFinished] = useState(false)
  const [setupStatusKnown, setSetupStatusKnown] = useState(false)
  const [setupStatusError, setSetupStatusError] = useState<string | null>(null)
  const [setupStatusReload, setSetupStatusReload] = useState(0)
  const [privacyReviewed, setPrivacyReviewed] = useState(false)
  const [navigating, setNavigating] = useState(false)
  const navigationPending = useRef(false)
  const beforeContinue = useRef<(() => Promise<boolean>) | null>(null)
  const registerBeforeContinue = useCallback((callback: (() => Promise<boolean>) | null) => {
    beforeContinue.current = callback
  }, [])
  // Pre-flight space check: when the user proposes drive sizes that
  // exceed available backingfiles space, the server returns the gap
  // and we surface it inline (with a deep-link to the snapshot UI)
  // instead of letting the apply call wedge mid-setup with the same
  // bail!. Null means "no current rejection".
  const [spaceRejection, setSpaceRejection] = useState<string | null>(null)

  // Keep formDataRef in sync with formData on every render. Load-bearing:
  // handleApply blurs the active input, waits a frame for the onChange
  // setState to commit, then reads this ref — so "edit size field, click
  // Apply without tabbing out" still applies the typed value. Do not move
  // this into an effect without testing that flow.
  // eslint-disable-next-line react-hooks/refs
  formDataRef.current = formData

  const handleChange = useCallback((key: string, value: string) => {
    setFormData((prev) => ({ ...prev, [key]: value }))
    if (key === "_analytics_choice" && (value === "true" || value === "false")) setSaveError(null)
    if (key === "_analytics_draft" && value !== "") setPrivacyReviewed(false)
  }, [])

  const handleBatchChange = useCallback((updates: Record<string, string>) => {
    setFormData((prev) => ({ ...prev, ...updates }))
    // When restoring from a backup, update the baseline so destructive change
    // detection compares against the backup values (not the fresh SD card defaults).
    // The WelcomeStep sets _restore_baseline when a backup restore completes.
    if (updates._restore_baseline === "true") {
      const baseline = { ...updates }
      delete baseline._restore_baseline
      originalDataRef.current = { ...(originalDataRef.current ?? {}), ...baseline }
      setIsRestoreFlow(true)
    }
  }, [])

  // Detect whether the user is re-running the wizard against an already-
  // completed setup. The Rust backend writes SENTRYUSB_SETUP_FINISHED at
  // the end of a successful run; /api/setup/status surfaces the marker.
  // Knowing this lets us show a clear "data preserved" banner so a user
  // who's just changing ARCHIVE_SERVER doesn't worry that hitting Apply
  // will format anything (it won't, after the partition.rs idempotency
  // fix and the runner's already_finished guard).
  useEffect(() => {
    const controller = new AbortController()
    let cancelled = false
    const timeout = setTimeout(() => controller.abort(), 10_000)
    fetch("/api/setup/status", { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error("Setup status unavailable")
        const data = await response.json()
        if (typeof data?.setup_finished !== "boolean") throw new Error("Invalid setup status")
        if (controller.signal.aborted) return
        setSetupAlreadyFinished(data.setup_finished)
        setSetupStatusKnown(true)
        setSetupStatusError(null)
      })
      .catch(() => { if (!cancelled) setSetupStatusError("Couldn't confirm this device's setup status.") })
      .finally(() => clearTimeout(timeout))
    return () => { cancelled = true; clearTimeout(timeout); controller.abort() }
  }, [setupStatusReload])

  // Hydrate Community Features prefs from the preference store on mount.
  // initialData (passed by callers) only carries sentryusb.conf keys, so the
  // pref-store-backed _community_* keys must be loaded separately. Caller-
  // supplied values in initialData (e.g., from the Settings Wraps toggle)
  // take precedence and are not overwritten here.
  useEffect(() => {
    let cancelled = false
    Promise.all([
      fetch("/api/config/preference?key=community_wraps_enabled").then((r) => r.json()).catch(() => null),
      fetch("/api/config/preference?key=community_chimes_enabled").then((r) => r.json()).catch(() => null),
    ]).then(([wraps, chimes]) => {
      if (cancelled) return
      const updates: Record<string, string> = {}
      if (wraps && wraps.value !== null && wraps.value !== undefined) {
        updates._community_wraps_enabled = wraps.value === "disabled" ? "false" : "true"
      }
      if (chimes && chimes.value !== null && chimes.value !== undefined) {
        updates._community_chimes_enabled = chimes.value === "disabled" ? "false" : "true"
      }
      if (Object.keys(updates).length === 0) return
      setFormData((prev) => {
        const next = { ...prev }
        for (const [k, v] of Object.entries(updates)) {
          if (next[k] === undefined) next[k] = v
        }
        return next
      })
    })
    return () => { cancelled = true }
  }, [])

  const StepComponent = steps[currentStep].component
  const currentStepError = getStepError(currentStep, formData, setupAlreadyFinished, setupStatusKnown)

  // Core apply logic — sends the given data to the server and triggers setup.
  async function doApply(dataToSave: SetupFormData) {
    setSaving(true)
    setSaveError(null)
    setSpaceRejection(null)
    const outcome = await applySetup(dataToSave, markApplying)
    if (outcome.status === "started") {
      markRunning()
    } else {
      if (outcome.status === "space") setSpaceRejection(outcome.message)
      else if (outcome.status === "error") setSaveError(outcome.message)
      reset()
    }
    setSaving(false)
  }

  // Called when user clicks "Apply & Run Setup" — checks for destructive changes first.
  async function handleApply() {
    // SizeInput commits its value on blur. If the user clicks Apply while
    // still typing in a size field, the typed value (with unit) hasn't
    // flushed yet. Force the active element to blur, then wait one frame
    // for the resulting setState to commit before reading formDataRef.
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur()
    }
    await new Promise<void>((r) => requestAnimationFrame(() => r()))
    const data = formDataRef.current
    if (!setupStatusKnown || (!setupAlreadyFinished && !privacyReviewed)) {
      setCurrentStep(1)
      return
    }

    const firstInvalidIdx = steps.findIndex((_, i) => getStepError(i, data, setupAlreadyFinished, setupStatusKnown) !== null)
    if (firstInvalidIdx !== -1) {
      setCurrentStep(firstInvalidIdx)
      setSaveError(getStepError(firstInvalidIdx, data, setupAlreadyFinished, setupStatusKnown))
      return
    }

    const changes = detectDestructiveChanges(data, originalDataRef.current)
    if (changes.length > 0) {
      setDestructiveWarning(changes)
      return
    }

    doApply(data)
  }

  // User confirmed: apply everything including destructive changes.
  function handleApplyAll() {
    setDestructiveWarning(null)
    doApply(formData)
  }

  // User chose to skip destructive changes: revert those fields to original values.
  function handleSkipDestructive() {
    if (!destructiveWarning || !originalDataRef.current) return
    const safeData = revertDestructiveChanges(formData, originalDataRef.current, destructiveWarning)
    setDestructiveWarning(null)
    doApply(safeData)
  }

  const isLast = currentStep === steps.length - 1
  const isFirst = currentStep === 0
  async function selectStep(index: number) {
    if (navigationPending.current) return
    if (index <= currentStep) { setCurrentStep(index); return }
    if (index > 1 && (!setupStatusKnown || (!setupAlreadyFinished && !privacyReviewed)) && currentStep !== 1) {
      setCurrentStep(1)
      return
    }
    navigationPending.current = true
    setNavigating(true)
    try {
      if (beforeContinue.current && !await beforeContinue.current()) return
      if (currentStep === 1) {
        if (!setupStatusKnown || !beforeContinue.current) return
        setPrivacyReviewed(true)
      }
      for (let step = 0; step < index; step++) {
        if (step === 1 && currentStep === 1) continue
        if (getStepError(step, formDataRef.current, setupAlreadyFinished, setupStatusKnown) !== null) { setCurrentStep(step); return }
      }
      setSaveError(null)
      setCurrentStep(index)
    } finally {
      navigationPending.current = false
      setNavigating(false)
    }
  }

  // ── Destructive change warning dialog ──
  if (destructiveWarning) {
    return (
      <DialogLayer label="Confirm drive changes" onClose={() => setDestructiveWarning(null)}>
        <div className="glass-card setup-wizard-glass flex w-full max-w-lg flex-col gap-5 p-8">
          <div className="flex items-start gap-4">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-amber-500/20">
              <WarningIcon className="h-6 w-6 text-amber-400" />
            </div>
            <div>
              <h2 className="text-lg font-semibold text-slate-100">
                {isRestoreFlow ? "Drive Sizes Changed From Backup" : "Data Will Be Deleted"}
              </h2>
              <p className="mt-1 text-sm text-slate-400">
                {isRestoreFlow
                  ? "You changed drive sizes from what was in your backup. This will cause the SSD to be reformatted, which will erase all existing footage and data on the affected drives."
                  : "The following changes require drive images to be recreated. All data on the affected drives will be permanently lost."}
              </p>
            </div>
          </div>

          <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 p-4">
            <ul className="space-y-3">
              {destructiveWarning.map((change) => (
                <li key={change.key} className="flex flex-col gap-0.5">
                  <span className="text-sm font-medium text-slate-200">{change.label}</span>
                  <span className="text-xs text-slate-400">{change.reason}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
            <button
              onClick={() => setDestructiveWarning(null)}
              className="rounded-lg border border-white/10 bg-white/5 px-4 py-2 text-sm font-medium text-slate-300 transition-colors hover:bg-white/10"
            >
              Cancel
            </button>
            <button
              onClick={handleSkipDestructive}
              className="rounded-lg border border-blue-500/30 bg-blue-500/10 px-4 py-2 text-sm font-medium text-blue-400 transition-colors hover:bg-blue-500/20"
            >
              {isRestoreFlow ? "Restore Backup Sizes" : "Skip Data-Affecting Changes"}
            </button>
            <button
              onClick={handleApplyAll}
              className="rounded-lg bg-red-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-red-600"
            >
              {isRestoreFlow ? "Continue & Reformat" : "Delete Data & Apply All"}
            </button>
          </div>
        </div>
      </DialogLayer>
    )
  }

  // ── Progress screen (shown after Apply) ──
  if (phase !== "idle") {
    return (
      <SetupRunScreen
        phase={phase}
        message={setupMessage}
        deviceIp={deviceIp}
        onClose={onClose}
        onBack={() => { reset(); setCurrentStep(steps.length - 1) }}
        onRetry={handleApply}
        doneLabel="Go to Dashboard"
        backLabel="Back to Wizard"
      />
    )
  }

  // ── Wizard steps ──
  return (
    <DialogLayer label="Setup Wizard" onClose={onClose} dismissable={!navigating}>
      <div className="glass-card setup-wizard-glass relative flex h-[min(90vh,900px)] w-full max-w-5xl flex-col overflow-hidden">
        {/* Header with step indicator */}
        <div className="shrink-0 border-b border-white/5 px-6 py-4">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-lg font-semibold text-slate-100">
              Setup Wizard
            </h2>
            <button
              onClick={onClose}
              disabled={navigating}
              className="rounded-lg px-3 py-1 text-sm text-slate-500 hover:bg-white/5 hover:text-slate-300"
            >
              Cancel
            </button>
          </div>

          {/* Step progress bar */}
          <p className="mb-2 text-sm text-slate-300" aria-live="polite">Step {currentStep + 1} of {steps.length} · {steps[currentStep].title}</p>
          <div className="mb-2 sm:hidden"><SelectMenu label="Go to setup step" fullWidth disabled={navigating} value={String(currentStep)}
            onChange={value => selectStep(Number(value))}
            options={steps.map((step, index) => ({ value: String(index), label: `${index + 1}. ${step.title}` }))} /></div>
          <div className="setup-stepper hidden sm:flex" aria-label="Setup steps">
            {steps.map((step, i) => (
              <button
                key={step.id}
                onClick={() => selectStep(i)}
                disabled={navigating}
                className="setup-step group"
                aria-current={i === currentStep ? "step" : undefined}
                aria-label={`Step ${i + 1}: ${step.title}`}
                title={step.title}
              >
                <div
                  className={cn(
                    "h-1 w-full rounded-full transition-all",
                    i === currentStep
                      ? "bg-blue-400"
                      : i < currentStep && getStepError(i, formData, setupAlreadyFinished, setupStatusKnown) !== null
                        ? "bg-red-500/70"
                        : i < currentStep
                          ? "bg-blue-500"
                          : "bg-slate-800"
                  )}
                />
                <span
                  className={cn(
                    "font-medium",
                    i === currentStep ? "text-slate-200" : i < currentStep ? "text-slate-400" : "text-slate-500"
                  )}
                >
                  {step.title}
                </span>
              </button>
            ))}
          </div>
        </div>

        {/* Step content */}
        <div key={currentStep} className="flex-1 overflow-y-auto px-6 py-5">
          <StepComponent
            data={formData}
            onChange={handleChange}
            onBatchChange={handleBatchChange}
            setupAlreadyFinished={setupAlreadyFinished}
            setupStatusKnown={setupStatusKnown}
            registerBeforeContinue={registerBeforeContinue}
          />
        </div>

        {/* Footer navigation */}
        <div className="shrink-0 border-t border-white/5 px-6 py-4">
          {/*
            Re-run-aware "data preserved" banner. Only shown on the
            final step of an already-completed setup, when no
            destructive change is staged. Communicates clearly that
            hitting Apply will not touch the partition or drive
            images — the user is just updating a config value. This
            removes the surprise factor that drove the original
            "I changed my archive server and lost everything"
            complaint.
          */}
          {isLast
            && setupAlreadyFinished
            // originalDataRef must stay a ref (apply handlers read it at event
            // time); every write is paired with a setFormData, so this render
            // read is never stale.
            // eslint-disable-next-line react-hooks/refs
            && detectDestructiveChanges(formData, originalDataRef.current).length === 0
            && !saveError
            && !currentStepError
            && !spaceRejection && (
              <div className="mb-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
                <span className="font-medium">Your data is safe.</span>{" "}
                Setup will only update settings — the dashcam drive,
                snapshots, and other drives will be preserved.
              </div>
            )}
          {spaceRejection && (
            <div className="mb-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs">
              <p className="font-medium text-amber-300">Not enough free space</p>
              <p className="mt-1 text-slate-300">{spaceRejection}</p>
              <a
                href="/snapshots"
                className="mt-2 inline-block text-amber-300 underline hover:text-amber-200"
              >
                Open snapshot management →
              </a>
            </div>
          )}
          {setupStatusError && (
            <div className="mb-2 flex items-center gap-2 text-sm text-red-400" role="alert">
              <span>{setupStatusError}</span>
              <button type="button" className="underline" onClick={() => {
                setSetupStatusError(null)
                setSetupStatusKnown(false)
                setSetupStatusReload(value => value + 1)
              }}>Retry setup status</button>
            </div>
          )}
          {saveError && (
            <p className="mb-2 text-sm text-red-400">{saveError}</p>
          )}
          {currentStepError && (
            <p className="mb-2 text-sm text-red-400">{currentStepError}</p>
          )}
          <div className="flex items-center justify-between">
            <button
              onClick={() => selectStep(currentStep - 1)}
              disabled={isFirst || navigating}
              className={cn(
                "flex items-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium transition-colors",
                isFirst
                  ? "text-slate-600"
                  : "text-slate-400 hover:bg-white/5 hover:text-slate-200"
              )}
            >
              <ChevronLeftIcon className="h-4 w-4" />
              Back
            </button>

            <span className="text-xs text-slate-600">
              {currentStep + 1} / {steps.length}
            </span>

            {isLast ? (
              <button
                onClick={handleApply}
                disabled={saving}
                className="flex items-center gap-1.5 rounded-lg bg-blue-500 px-5 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-600 disabled:opacity-50"
              >
                {saving ? (
                  <ProgressActivityIcon className="h-4 w-4 animate-spin" />
                ) : (
                  <CheckIcon className="h-4 w-4" />
                )}
                Apply & Run Setup
              </button>
            ) : (
              <button
                onClick={() => selectStep(currentStep + 1)}
                disabled={!!currentStepError || navigating}
                className="flex items-center gap-1.5 rounded-lg bg-blue-500/20 px-4 py-2 text-sm font-medium text-blue-400 transition-colors hover:bg-blue-500/30 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Next
                <ChevronRightIcon className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    </DialogLayer>
  )
}
