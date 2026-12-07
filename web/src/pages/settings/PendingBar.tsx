import { ProgressActivityIcon } from "@/components/icons"
import { RowButton } from "@/components/settings/rows/SettingsRows"

interface Props {
  /** How many changes are staged. */
  count: number
  /** The checks before the review dialog are running. */
  busy: boolean
  onDiscard: () => void
  onReview: () => void
  /** Without it the changes need no restart and Save writes them at once. */
  restart?: boolean
  onSave?: () => void
}

const BAR = "mx-auto flex w-full max-w-[760px] flex-wrap items-center gap-3 rounded-[14px] border border-amber-400/40 bg-[rgba(16,20,27,0.97)] px-4 py-3 shadow-[0_14px_50px_rgba(0,0,0,0.6)] backdrop-blur-md"

/** Shown while saved changes wait for the Pi's next restart. */
export function RestartPendingBar({ busy, onRestart }: { busy: boolean; onRestart: () => void }) {
  return (
    <div role="region" aria-label="Restart pending" className={BAR}>
      <div className="min-w-[160px] flex-1">
        <div className="t-md font-semibold">Restart pending</div>
        <div className="t-sm text-slate-600">Saved changes apply when the Pi next starts.</div>
      </div>
      <RowButton kind="solid" onClick={onRestart} disabled={busy}>
        {busy && <ProgressActivityIcon className="h-3.5 w-3.5 animate-spin" />}
        Restart now
      </RowButton>
    </div>
  )
}

/** The bar that collects the staged changes until they are saved or applied. */
export function PendingBar({ count, busy, onDiscard, onReview, restart = true, onSave }: Props) {
  if (!restart) {
    return (
      <div role="region" aria-label="Unsaved changes" className={BAR}>
        <div className="min-w-[160px] flex-1">
          <div className="t-md font-semibold">{count} unsaved change{count === 1 ? "" : "s"}</div>
        </div>
        <RowButton onClick={onDiscard} disabled={busy}>Discard</RowButton>
        <RowButton kind="solid" onClick={onSave} disabled={busy}>
          {busy && <ProgressActivityIcon className="h-3.5 w-3.5 animate-spin" />}
          Save
        </RowButton>
      </div>
    )
  }
  return (
    <div role="region" aria-label="Changes to apply" className={BAR}>
      <div className="min-w-[160px] flex-1">
        <div className="t-md font-semibold">{count} change{count === 1 ? "" : "s"} to apply</div>
        <div className="t-sm text-slate-600">The Pi restarts to apply them.</div>
      </div>
      <RowButton onClick={onDiscard} disabled={busy}>Discard</RowButton>
      <RowButton kind="solid" onClick={onReview} disabled={busy}>
        {busy && <ProgressActivityIcon className="h-3.5 w-3.5 animate-spin" />}
        Review &amp; apply
      </RowButton>
    </div>
  )
}
