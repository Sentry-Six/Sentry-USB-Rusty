import { ErrorIcon } from "@/components/icons"
import { DialogLayer } from "@/components/ui/Modal"
import type { SetupPhase } from "@/lib/setup/useSetupMonitor"
import { SetupProgress } from "./SetupProgress"

interface SetupRunScreenProps {
  /** Any phase but "idle". */
  phase: Exclude<SetupPhase, "idle">
  message: string
  deviceIp: string | null
  /** Leaves the screen once the run is over. */
  onClose: () => void
  /** After a failed run: back to editing. */
  onBack: () => void
  /** After a failed run: apply again. */
  onRetry: () => void
  doneLabel: string
  backLabel: string
}

/** The progress screen shown from the moment a setup run is applied. */
export function SetupRunScreen({ phase, message, deviceIp, onClose, onBack, onRetry, doneLabel, backLabel }: SetupRunScreenProps) {
  const isInProgress = phase === "applying" || phase === "running" || phase === "rebooting" || phase === "finalizing"
  return (
    <DialogLayer label="Setup progress" onClose={onClose} dismissable={!isInProgress}>
      <div className="glass-card setup-wizard-glass flex w-full max-w-2xl flex-col gap-6 p-8 lg:max-w-5xl">
        {isInProgress ? (
          <>
            <div className="text-center">
              <h2 className="text-xl font-semibold text-slate-100">
                {phase === "finalizing" ? "Almost Done!" : "Setting Up Sentry USB"}
              </h2>
              <p className="mt-2 text-sm text-slate-400">{message}</p>
              {phase !== "finalizing" && (
                <p className="mt-2 text-xs text-slate-600">
                  The device will reboot multiple times — this is normal. Do not power off.
                </p>
              )}
              {phase === "finalizing" && (
                <p className="mt-2 text-xs text-slate-600">
                  Performing final reboot. This page will redirect automatically.
                </p>
              )}
              {(phase === "rebooting" || phase === "finalizing") &&
                deviceIp && window.location.hostname !== deviceIp && (
                <p className="mt-2 text-xs text-slate-500">
                  If this page doesn't reconnect, open{" "}
                  <a href={`http://${deviceIp}`} className="text-blue-400 hover:underline">
                    http://{deviceIp}
                  </a>{" "}
                  in a new tab — sentryusb.local can stop resolving between reboots.
                </p>
              )}
            </div>
            <SetupProgress phase={phase} deviceIp={deviceIp ?? undefined} />
          </>
        ) : phase === "complete" ? (
          <>
            <div className="text-center">
              <h2 className="text-xl font-semibold text-slate-100">
                Setup Complete!
              </h2>
              <p className="mt-2 text-sm text-slate-400">{message}</p>
            </div>
            <SetupProgress complete phase="complete" />
            <div className="flex justify-center">
              <button
                onClick={onClose}
                className="rounded-xl bg-blue-500 px-6 py-2.5 text-sm font-medium text-white transition-colors hover:bg-blue-600"
              >
                {doneLabel}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="text-center">
              <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-full bg-red-500/20">
                <ErrorIcon className="h-7 w-7 text-red-400" />
              </div>
              <h2 className="text-xl font-semibold text-slate-100">Setup Error</h2>
              <p className="mt-2 text-sm text-red-400">{message}</p>
            </div>
            <SetupProgress phase="error" />
            <div className="flex justify-center gap-3">
              <button
                onClick={onBack}
                className="rounded-xl border border-white/10 bg-white/5 px-4 py-2.5 text-sm font-medium text-slate-300 transition-colors hover:bg-white/10"
              >
                {backLabel}
              </button>
              <button
                onClick={onRetry}
                className="rounded-xl bg-blue-500 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-blue-600"
              >
                Retry
              </button>
            </div>
          </>
        )}
      </div>
    </DialogLayer>
  )
}
