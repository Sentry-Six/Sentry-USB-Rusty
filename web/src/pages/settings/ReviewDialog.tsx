import type { ReactNode } from "react"
import { Link } from "react-router-dom"
import { ProgressActivityIcon } from "@/components/icons"
import { Callout, RowButton } from "@/components/settings/rows/SettingsRows"
import { Modal } from "@/components/ui/Modal"
import type { PendingChange, ReviewView } from "@/lib/settings/configDraft"
import { cn } from "@/lib/utils"

interface Props {
  view: ReviewView
  /** Checking or saving: the buttons wait. */
  busy: boolean
  /** Why the last apply did not start. */
  error: string | null
  onClose: () => void
  onSkipDestructive: () => void
  onApply: () => void
  /** Save now and apply when the Pi next starts. Not offered when a drive is erased. */
  onApplyLater: () => void
}

const LIST = "flex flex-col gap-1.5"
const ITEM = "rounded-[10px] border border-white/[0.06] bg-white/[0.02] px-[11px] py-[9px] text-[12.5px]"
const ITEM_DANGER = "border-red-400/30 bg-red-400/[0.06]"

function Changes({ pending }: { pending: PendingChange[] }) {
  return (
    <ul className={LIST}>
      {pending.map((change) => (
        <li key={change.key} className={ITEM}>
          <b className="font-semibold text-slate-100">{change.label}</b>
          <span className="mt-0.5 block break-words text-[11.5px] text-slate-600">{change.from} → {change.to}</span>
        </li>
      ))}
    </ul>
  )
}

/**
 * The step between "Review & apply" and the setup run. What it shows
 * follows `reviewView`: what to fix, why there is no room, what will be
 * erased, or the plain list of changes.
 */
export function ReviewDialog({ view, busy, error, onClose, onSkipDestructive, onApply, onApplyLater }: Props) {
  let title: ReactNode
  let body: ReactNode
  let actions: ReactNode
  const spinner = busy && <ProgressActivityIcon className="h-3.5 w-3.5 animate-spin" />

  if (view.kind === "errors") {
    title = "Fix these first"
    body = (
      <ul className={LIST}>
        {view.errors.map((message) => <li key={message} className={cn(ITEM, ITEM_DANGER, "text-red-200")}>{message}</li>)}
      </ul>
    )
    actions = <RowButton onClick={onClose}>Back</RowButton>
  } else if (view.kind === "space") {
    title = <span className="text-red-300">Not enough free space</span>
    body = (
      <>
        <p className="text-[12.5px] text-slate-300">{view.message}</p>
        <p><Link to="/snapshots" className="text-[12.5px] text-blue-400 hover:text-blue-300">Open snapshot management →</Link></p>
        <Changes pending={view.pending} />
      </>
    )
    actions = <RowButton onClick={onClose}>Back</RowButton>
  } else if (view.kind === "destructive") {
    title = <span className="text-red-300">Data Will Be Deleted</span>
    body = (
      <>
        <p className="text-[12.5px] text-slate-300">
          The following changes require drive images to be recreated. All data on the affected drives will be permanently lost.
        </p>
        <ul className={LIST}>
          {view.changes.map((change) => (
            <li key={change.key} className={cn(ITEM, ITEM_DANGER)}>
              <b className="font-semibold text-slate-100">{change.label}</b>
              <span className="mt-0.5 block text-[11.5px] text-red-200">{change.reason}</span>
            </li>
          ))}
        </ul>
        {view.others > 0 && <p className="t-sm text-slate-600">Also applying {view.others} other change{view.others === 1 ? "" : "s"}.</p>}
      </>
    )
    actions = (
      <>
        <RowButton onClick={onClose} disabled={busy}>Cancel</RowButton>
        <RowButton onClick={onSkipDestructive} disabled={busy}>Skip Data-Affecting Changes</RowButton>
        <RowButton kind="destructive" onClick={onApply} disabled={busy}>{spinner}Delete Data &amp; Apply All</RowButton>
      </>
    )
  } else {
    title = `Apply ${view.pending.length} change${view.pending.length === 1 ? "" : "s"}`
    body = (
      <>
        <Changes pending={view.pending} />
        {view.safe && (
          <Callout tone="green">
            Your data is safe. Setup will only update settings — the dashcam drive, snapshots, and other drives will be preserved.
          </Callout>
        )}
        <p className="t-sm text-slate-600">The device may reboot during setup.</p>
      </>
    )
    actions = (
      <>
        <RowButton onClick={onClose} disabled={busy}>Cancel</RowButton>
        <RowButton onClick={onApplyLater} disabled={busy}>Apply at next restart</RowButton>
        <RowButton kind="solid" onClick={onApply} disabled={busy}>{spinner}Apply &amp; restart</RowButton>
      </>
    )
  }

  return (
    <Modal title={title} onClose={onClose} dismissable={!busy}
      footer={<div className="flex flex-wrap justify-end gap-2">{actions}</div>}>
      <div className="flex flex-col gap-3">
        {body}
        {error && <p role="alert" className="text-[12.5px] text-red-300">{error}</p>}
      </div>
    </Modal>
  )
}
