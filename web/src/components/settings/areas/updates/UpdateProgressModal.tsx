import { CheckCircleIcon, ProgressActivityIcon } from "@/components/icons"
import { Modal } from "@/components/ui/Modal"
import { cn } from "@/lib/utils"
import type { Updates } from "./useUpdates"

const HEADINGS: Partial<Record<Updates["updateStatus"], string>> = {
  checking_internet: "Checking connection",
  checking: "Checking release",
  downloading: "Downloading update",
  installing: "Installing update",
  updating_scripts: "Updating scripts",
  restarting: "Restarting Pi",
  reconnecting: "Waiting for Pi to come back online",
  done: "Update complete",
}

/** The progress dialog while an update installs and the Pi restarts. */
export function UpdateProgressModal({ updates }: { updates: Updates }) {
  const { updateStatus: status, updateMessage, downloadPercent, installedVersion, version } = updates
  if (!updates.showModal) return null
  return (
    <Modal title={status === "done" ? "Update Complete" : "Installing Update"} onClose={updates.closeModal} dismissable={false} size="sm">
      <div className="flex flex-col items-center gap-3 py-6 text-center">
        {status === "done"
          ? <CheckCircleIcon className="h-12 w-12 text-emerald-400" />
          : <ProgressActivityIcon className="h-12 w-12 animate-spin text-blue-400" />}
        <h2 className="text-lg font-semibold text-slate-100">{HEADINGS[status]}</h2>
        {status === "downloading" && (
          <div className="w-full px-4">
            <div className="h-2 w-full overflow-hidden rounded-full bg-slate-700/50">
              <div className={cn("h-full rounded-full bg-blue-400 transition-[width] duration-300", downloadPercent === null && "animate-pulse")}
                style={{ width: `${downloadPercent ?? 100}%` }} />
            </div>
            {downloadPercent !== null && <p className="mt-1.5 text-xs text-slate-400">{downloadPercent}%</p>}
          </div>
        )}
        <p className="text-sm text-slate-400">
          {status === "restarting" && "Applying update — this takes about 30 seconds."}
          {status === "reconnecting" && "Don't close this tab."}
          {status === "done" ? (
            <>Now running <span className="font-mono text-slate-200">{installedVersion ?? version}</span>.</>
          ) : (
            status !== "restarting" && status !== "reconnecting" && (updateMessage || "Don't close this tab.")
          )}
        </p>
      </div>
    </Modal>
  )
}
