import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useSearchParams } from "react-router-dom"
import { ChevronLeftIcon, CloseIcon, ProgressActivityIcon } from "@/components/icons"
import { SectionErrorBoundary } from "@/components/ErrorBoundary"
import { AreaScopeContext, type AreaScope } from "@/components/settings/rows/rowContext"
import { RowButton } from "@/components/settings/rows/SettingsRows"
import { SetupRunScreen } from "@/components/setup/SetupRunScreen"
import { useUpdateAvailable } from "@/hooks/useUpdateAvailable"
import { useVersion } from "@/hooks/useVersion"
import { api, type PiStatus } from "@/lib/api"
import { AREA_NAMES, DEFAULT_AREA, areaFromParams, wizardStepTarget, type AreaId } from "@/lib/settings/areas"
import { draftNeedsRestart, pendingChanges, reviewDraft, reviewView, useConfigDraft } from "@/lib/settings/configDraft"
import { searchRows, type AreaMatches } from "@/lib/settings/search"
import { areaSummaries } from "@/lib/settings/summaries"
import { useUnits } from "@/lib/units"
import { cn } from "@/lib/utils"
import { AreaNav } from "./settings/AreaNav"
import { PendingBar, RestartPendingBar } from "./settings/PendingBar"
import { ReviewDialog } from "./settings/ReviewDialog"
import { AREAS, areaDef, type AreaDef } from "./settings/registry"
import { SettingsShellContext, type SettingsShell } from "./settings/shellContext"
import { useApplyFlow } from "./settings/useApplyFlow"
import { useRowLink } from "./settings/useRowLink"
import { useWideLayout } from "./settings/useWideLayout"

/**
 * Settings: the nine areas on the left with search above them, the open
 * area on the right. On a narrow screen the list is the first screen and
 * an area opens over it. The open area lives in the link (`?area=`).
 */
export default function Settings() {
  const [params, setParams] = useSearchParams()
  const wide = useWideLayout()
  const linked = areaFromParams(params)
  const store = useConfigDraft()
  const flow = useApplyFlow()
  const version = useVersion()
  const { tempF, systemTempF, km, pressureBar } = useUnits()
  const { available: updateAvailable } = useUpdateAvailable()
  const [query, setQuery] = useState("")
  const searchRef = useRef<HTMLInputElement>(null)

  // ── Device status, for the summaries and the areas that show it ──
  const [status, setStatus] = useState<PiStatus | null>(null)
  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await api.getStatus())
    } catch {
      /* keep the last reply */
    }
  }, [])
  useEffect(() => {
    let mounted = true
    const poll = () => api.getStatus().then((data) => { if (mounted) setStatus(data) }).catch(() => {})
    poll()
    const id = setInterval(poll, 4000)
    return () => {
      mounted = false
      clearInterval(id)
    }
  }, [])

  // ── Old links: `?tab=` becomes the area that took its place, `?wizard=<step>` the area (and row) holding that step ──
  useEffect(() => {
    const step = params.get("wizard")
    if (step === null && !params.has("tab")) return
    const next = new URLSearchParams(params)
    next.delete("tab")
    next.delete("wizard")
    next.delete("area")
    next.delete("row")
    const target = step !== null ? wizardStepTarget(step) : { area: linked }
    if (target.area) next.set("area", target.area)
    if (target.area && target.row) next.set("row", target.row)
    setParams(next, { replace: true })
  }, [params, linked, setParams])

  const selectArea = useCallback((area: AreaId | null) => {
    setQuery("")
    const next = new URLSearchParams(params)
    next.delete("row")
    if (area) next.set("area", area)
    else next.delete("area")
    // On a narrow screen an area opens over the list, so Back returns to it.
    setParams(next, { replace: wide })
    document.querySelector("main")?.scrollTo?.({ top: 0 })
  }, [params, setParams, wide])

  const clearTravelModeRequest = useCallback(() => {
    const next = new URLSearchParams(params)
    next.delete("travel")
    setParams(next, { replace: true })
  }, [params, setParams])

  // "/" jumps to search, unless something is being typed or a dialog is open.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target?.closest?.("input, textarea, select, [contenteditable=''], [contenteditable='true'], [role='dialog']")) return
      if (!searchRef.current) return
      event.preventDefault()
      searchRef.current.focus()
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [])

  const hostname = store.original.SENTRYUSB_HOSTNAME || null
  const travelModeRequested = params.get("travel") === "1"
  const { runNow, busy: setupBusy } = flow
  const shell = useMemo<SettingsShell>(() => ({
    status, refreshStatus, version, hostname, runSetup: () => { void runNow() }, setupBusy,
    travelModeRequested, clearTravelModeRequest,
  }), [status, refreshStatus, version, hostname, runNow, setupBusy, travelModeRequested, clearTravelModeRequest])

  const summaries = useMemo(() => areaSummaries({
    config: store.original, prefs: store.prefs, status, version, updateAvailable,
    units: { tempF, systemTempF, km, pressureBar },
  }), [store.original, store.prefs, status, version, updateAvailable, tempF, systemTempF, km, pressureBar])

  const pending = useMemo(() => pendingChanges(store.original, store.draft), [store.original, store.draft])
  // Changes the Pi takes at once are saved from the bar; the rest go through the review.
  const needsRestart = useMemo(() => draftNeedsRestart(store.original, store.draft), [store.original, store.draft])
  const pendingCounts = useMemo(() => {
    const counts: Partial<Record<AreaId, number>> = {}
    for (const change of pending) counts[change.area] = (counts[change.area] ?? 0) + 1
    return counts
  }, [pending])

  const matches = useMemo(() => searchRows(AREAS.map((area) => ({ area: area.id, rows: area.rows })), query), [query])
  const searching = query.trim() !== ""
  // A wide screen always has an area open; a narrow one opens it from the list.
  const open: AreaId | null = linked ?? (wide ? DEFAULT_AREA : null)
  const toast = store.error ?? (flow.open ? null : flow.error)
  useRowLink(params, setParams, !searching && open !== null && open === linked)

  const nav = (
    <AreaNav selected={searching ? null : open} summaries={summaries} pendingCounts={pendingCounts}
      query={query} onQuery={setQuery} onSelect={selectArea} searchRef={searchRef} searchOnly={!wide && searching} />
  )
  const body = searching
    ? <SearchResults query={query} matches={matches} />
    : open && <AreaPane key={open} area={areaDef(open)} summary={summaries[open]} />

  return (
    <SettingsShellContext.Provider value={shell}>
      {/* As tall as the window, so the pending bar rests at its bottom edge. */}
      <div className="flex min-h-[calc(100dvh-6.5rem-var(--page-end,0px))] flex-col md:min-h-[calc(100dvh-3.5rem-var(--page-end,0px))]">
        {store.status === "error" && (
          <div role="alert" className="banner banner--error mb-3">
            <div className="banner-body"><div className="banner-title text-red-300">{store.loadError}</div></div>
            <RowButton onClick={() => { void store.load() }}>Retry</RowButton>
          </div>
        )}

        {wide ? (
          // Starts at the page's left edge, like every other page; the area
          // stops at 760px so a label stays near its control.
          <div className="grid grid-cols-[270px_minmax(0,760px)] items-start gap-[22px]">
            <div className="sticky top-4">{nav}</div>
            <div className="min-w-0">{body}</div>
          </div>
        ) : searching ? (
          <div>
            {nav}
            <div className="mt-2">{body}</div>
          </div>
        ) : open ? (
          <div>
            <button type="button" onClick={() => selectArea(null)} className="mb-2.5 inline-flex items-center gap-1.5 text-xs text-slate-600 hover:text-slate-300">
              <ChevronLeftIcon className="h-3.5 w-3.5" /> Settings
            </button>
            {body}
          </div>
        ) : (
          <div>
            <h1 className="mb-3 text-xl font-semibold tracking-[-0.01em] text-slate-100">Settings</h1>
            {nav}
          </div>
        )}

        {(toast || pending.length > 0 || flow.restartPending) && (
          <div className={cn("pointer-events-none sticky bottom-3.5 z-40 mt-auto flex flex-col gap-2 pt-6 [&>*]:pointer-events-auto",
            wide && "ml-[292px] max-w-[760px]")}>
            {toast && (
              <div role="alert" className="mx-auto flex w-full max-w-[760px] items-center gap-3 rounded-[14px] border border-red-400/30 bg-[rgba(16,20,27,0.97)] px-4 py-2.5 text-[12.5px] text-red-200 shadow-[0_14px_50px_rgba(0,0,0,0.6)]">
                <span className="min-w-0 flex-1">{toast}</span>
                <button type="button" aria-label="Dismiss" onClick={() => { store.clearError(); flow.dismissError() }}
                  className="rounded-lg p-1 text-slate-600 hover:bg-white/10 hover:text-slate-100">
                  <CloseIcon className="h-4 w-4" />
                </button>
              </div>
            )}
            {pending.length > 0 ? (
              <PendingBar count={pending.length} busy={flow.busy && !flow.open} onDiscard={store.discard} onReview={() => { void flow.review() }}
                restart={needsRestart} onSave={() => { void store.saveStaged() }} />
            ) : flow.restartPending && (
              <RestartPendingBar busy={flow.busy} onRestart={() => { void flow.runNow() }} />
            )}
          </div>
        )}
      </div>

      {flow.open && flow.phase === "idle" && pending.length > 0 && (
        <ReviewDialog view={reviewView(reviewDraft(store.original, store.draft), flow.spaceRejection)} busy={flow.busy} error={flow.error}
          onClose={flow.close} onSkipDestructive={() => { void flow.skipDestructive() }} onApply={() => { void flow.apply() }}
          onApplyLater={() => { void flow.applyLater() }} />
      )}
      {flow.phase !== "idle" && (
        <SetupRunScreen phase={flow.phase} message={flow.setupMessage} deviceIp={flow.deviceIp}
          onClose={flow.finish} onBack={flow.finish} onRetry={() => { void flow.retry() }}
          doneLabel="Done" backLabel="Back to Settings" />
      )}
    </SettingsShellContext.Provider>
  )
}

function AreaFallback() {
  return (
    <div className="flex h-32 items-center justify-center">
      <ProgressActivityIcon className="h-5 w-5 animate-spin text-slate-500" />
    </div>
  )
}

/** The right pane: the area's heading, then the area itself, loaded on demand. */
function AreaPane({ area, summary }: { area: AreaDef; summary: string }) {
  // The heading's slot for the buttons the area supplies with <AreaActions>.
  const [actionsSlot, setActionsSlot] = useState<HTMLDivElement | null>(null)
  const scope = useMemo<AreaScope>(() => ({ area: area.id, filter: null, actionsSlot }), [area.id, actionsSlot])
  return (
    <section aria-labelledby="settings-area-title">
      <div className="flex flex-wrap items-start gap-3">
        <span className={cn(`halo-${area.halo}`, "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px]")}>
          <area.icon className="h-4 w-4" />
        </span>
        <div className="min-w-[200px] flex-1">
          <h2 id="settings-area-title" className="text-xl font-semibold leading-7 tracking-[-0.01em] text-slate-100">{area.name}</h2>
          <div className="t-sm text-slate-600">{summary || " "}</div>
        </div>
        <div ref={setActionsSlot} className="flex flex-wrap gap-1.5 empty:hidden" />
      </div>
      <AreaScopeContext.Provider value={scope}>
        <SectionErrorBoundary>
          <Suspense fallback={<AreaFallback />}>
            <area.Component />
          </Suspense>
        </SectionErrorBoundary>
      </AreaScopeContext.Provider>
    </section>
  )
}

/** Search results: the rows that match, under the name of the area they belong to. */
function SearchResults({ query, matches }: { query: string; matches: AreaMatches[] }) {
  // Rows count themselves once drawn: a row its area is not showing right
  // now (a field of another archive type, say) is not a result.
  const [counts, setCounts] = useState<Partial<Record<AreaId, number>>>({})
  const [loaded, setLoaded] = useState<Partial<Record<AreaId, boolean>>>({})
  const [counters] = useState(() => new Map<AreaId, () => () => void>())
  const counterFor = (area: AreaId) => {
    let counter = counters.get(area)
    if (!counter) {
      const add = (delta: number) => setCounts((current) => ({ ...current, [area]: (current[area] ?? 0) + delta }))
      counter = () => {
        add(1)
        return () => add(-1)
      }
      counters.set(area, counter)
    }
    return counter
  }
  const onLoaded = useCallback((area: AreaId) => setLoaded((current) => (current[area] ? current : { ...current, [area]: true })), [])
  const total = matches.reduce((sum, match) => sum + (counts[match.area] ?? 0), 0)
  const loading = total === 0 && matches.some((match) => !loaded[match.area])
  return (
    <section aria-label="Search results">
      <h2 aria-live="polite" className="text-xl font-semibold tracking-[-0.01em] text-slate-100">
        {loading ? "\u00a0" : `${total} result${total === 1 ? "" : "s"}`}
      </h2>
      {matches.map((match) => (
        <AreaResults key={match.area} area={areaDef(match.area)} query={query} ids={match.ids}
          shown={(counts[match.area] ?? 0) > 0} countRow={counterFor(match.area)} onLoaded={onLoaded} />
      ))}
    </section>
  )
}

function AreaResults({ area, query, ids, shown, countRow, onLoaded }: {
  area: AreaDef; query: string; ids: string[]; shown: boolean; countRow: () => () => void; onLoaded: (area: AreaId) => void
}) {
  const key = ids.join("\n")
  const scope = useMemo<AreaScope>(
    () => ({ area: area.id, filter: { query, ids: new Set(key.split("\n")) }, actionsSlot: null, countRow }),
    [area.id, query, key, countRow],
  )
  return (
    <section aria-label={AREA_NAMES[area.id]}>
      <h3 className={cn("section-label mb-1.5 mt-4", !shown && "hidden")}>{AREA_NAMES[area.id]}</h3>
      <AreaScopeContext.Provider value={scope}>
        <SectionErrorBoundary>
          <Suspense fallback={<AreaFallback />}>
            <area.Component />
            <Loaded area={area.id} onLoaded={onLoaded} />
          </Suspense>
        </SectionErrorBoundary>
      </AreaScopeContext.Provider>
    </section>
  )
}

/** Drawn with an area's rows, so the results know the area has loaded. */
function Loaded({ area, onLoaded }: { area: AreaId; onLoaded: (area: AreaId) => void }) {
  useEffect(() => onLoaded(area), [area, onLoaded])
  return null
}
