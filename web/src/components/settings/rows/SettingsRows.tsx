import {
  useContext, useEffect, useId, useLayoutEffect, useState, type ButtonHTMLAttributes, type ReactNode,
} from "react"
import { createPortal } from "react-dom"
import { ChevronRightIcon } from "@/components/icons"
import { SectionErrorBoundary } from "@/components/ErrorBoundary"
import { useSetting } from "@/lib/settings/configDraft"
import { settingMeta } from "@/lib/settings/meta"
import { highlightParts } from "@/lib/settings/search"
import { cn } from "@/lib/utils"
import { GroupContext, rowDomId, useAreaScope } from "./rowContext"

// The building blocks of a Settings area: groups of rows, label on the left
// and control on the right. An area module (pages/settings/areas/<Name>Area.tsx,
// default export, no props) is a list of these:
//
//   const size = useSetting("CAM_SIZE")        // restart setting: set() stages it
//   const map = useSetting("DRIVE_MAP_ENABLED") // live setting: set() saves it now
//   <SettingsGroup title="Drives the car sees">
//     <SettingRow settingKey="CAM_SIZE" label="Dashcam" below={warning && <Callout tone="amber">{warning}</Callout>}>
//       <input value={size.value} onChange={(event) => size.set(event.target.value)} disabled={!size.ready} />
//     </SettingRow>
//   </SettingsGroup>
//   <AdvancedGroup>
//     <SettingRow settingKey="DRIVE_MAP_ENABLED" label="Map drives after archive">
//       <RowSwitch label="Map drives after archive" checked={map.value !== "false"} onChange={(on) => map.set(String(on))} />
//     </SettingRow>
//   </AdvancedGroup>
//
// Every row also gets an entry in the area's rows file (<name>.rows.ts) with
// the same id, which is what search reads.

const ROWS_BOX = "overflow-hidden rounded-xl border border-[#1e242f] bg-white/[0.015]"

/** Counts the rows drawn inside a group, so an empty group can hide itself. */
function useRowCount() {
  const [count, setCount] = useState(0)
  const [register] = useState(() => () => {
    setCount((current) => current + 1)
    return () => setCount((current) => current - 1)
  })
  return [count, register] as const
}

/** Whether a row with this search id is drawn here: always, except in search results it does not match. */
function useShown(id: string | undefined): boolean {
  const { filter, countRow } = useAreaScope()
  const group = useContext(GroupContext)
  const shown = !filter || (id !== undefined && filter.ids.has(id))
  // Before paint, so a group never flashes empty.
  useLayoutEffect(() => (shown ? group?.() : undefined), [shown, group])
  useEffect(() => (shown && filter ? countRow?.() : undefined), [shown, filter, countRow])
  return shown
}

interface GroupProps {
  /** The small-caps heading. */
  title: string
  children: ReactNode
}

/** A titled box of rows. It hides itself while it has no rows to show. */
export function SettingsGroup({ title, children }: GroupProps) {
  const { filter } = useAreaScope()
  const [count, register] = useRowCount()
  return (
    <section className={cn(filter ? "mt-1.5 first:mt-0" : "mt-[18px]", count === 0 && "hidden")}>
      {!filter && <h3 className="section-label mb-1.5">{title}</h3>}
      <div className={ROWS_BOX}>
        <GroupContext.Provider value={register}>{children}</GroupContext.Provider>
      </div>
    </section>
  )
}

/**
 * The collapsed "Advanced · N" group at the end of an area, N being the
 * rows inside. Its rows stay mounted while it is closed. Search opens it.
 */
export function AdvancedGroup({ children }: { children: ReactNode }) {
  const { filter } = useAreaScope()
  const [count, register] = useRowCount()
  const [opened, setOpened] = useState(false)
  const open = opened || !!filter
  const bodyId = useId()
  return (
    <section className={cn(filter ? "mt-1.5 first:mt-0" : "mt-3.5", count === 0 && "hidden")}>
      {!filter && (
        <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpened((value) => !value)}
          className="flex items-center gap-2 px-0.5 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-300">
          <ChevronRightIcon className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-90")} />
          Advanced · {count}
        </button>
      )}
      <div id={bodyId} data-advanced-body="" className={cn(ROWS_BOX, !open && "hidden")}>
        <GroupContext.Provider value={register}>{children}</GroupContext.Provider>
      </div>
    </section>
  )
}

const TAG = "ml-[7px] inline-block whitespace-nowrap rounded-[5px] border px-[5px] py-px align-[1px] text-[9.5px] font-semibold uppercase leading-[1.45] tracking-[0.06em]"

/** Marks a setting that is applied by a setup run. */
export function RestartTag() {
  return <span className={cn(TAG, "border-[#1e242f] text-slate-600")}>Restart</span>
}

/** Marks a setting whose change recreates a drive. */
export function ErasesDriveTag() {
  return <span className={cn(TAG, "border-red-400/30 text-red-300")}>Erases drive</span>
}

function Marked({ text }: { text: string }) {
  const { filter } = useAreaScope()
  if (!filter) return text
  return highlightParts(text, filter.query).map((part, index) => part.match
    ? <mark key={index} className="rounded-[3px] bg-accent/30 text-inherit">{part.text}</mark>
    : part.text)
}

interface RowProps {
  /**
   * The row's id for search: the one its entry in the area's rows file
   * carries. Defaults to `settingKey`. A row without one is left out of
   * search results.
   */
  id?: string
  /**
   * The setting the row edits, when it edits one. The row then shows that
   * setting's tags from the metadata table ("Restart", "Erases drive") and
   * the amber mark while a change to it is staged.
   */
  settingKey?: string
  /** Left side. A row with no label gives its whole width to the control. */
  label?: string
  /** Only where the design has one. */
  hint?: string
  /** Tags after the label, on top of the setting's own. */
  tags?: ReactNode
  /** Forces the staged mark, for a row that stands for several settings. */
  changed?: boolean
  /** Full-width slot under the row: a warning, an acknowledgment, an error. */
  below?: ReactNode
  /** The control. */
  children?: ReactNode
}

/** One row: label, optional hint and tags on the left, the control on the right. */
export function SettingRow(props: RowProps) {
  const id = props.id ?? props.settingKey
  const shown = useShown(id)
  if (!shown) return null
  return props.settingKey ? <BoundRow {...props} id={id} settingKey={props.settingKey} /> : <RowBody {...props} id={id} />
}

function BoundRow(props: RowProps & { settingKey: string }) {
  const { staged } = useSetting(props.settingKey)
  const meta = settingMeta(props.settingKey)
  return (
    <RowBody {...props} changed={props.changed ?? staged} tags={<>
      {meta.kind === "setup" && <RestartTag />}
      {meta.destructive && <ErasesDriveTag />}
      {props.tags}
    </>} />
  )
}

function RowBody({ id, label, hint, tags, changed, below, children }: RowProps) {
  const labelId = useId()
  return (
    <div id={id ? rowDomId(id) : undefined} role="group" aria-labelledby={label ? labelId : undefined} data-changed={changed ? "true" : undefined}
      className={cn(
        "relative -mt-px flex min-h-[46px] flex-wrap items-center gap-x-3.5 gap-y-2 border-t border-white/[0.06] px-3.5 py-2.5",
        changed && "before:absolute before:bottom-2 before:left-0 before:top-2 before:w-[3px] before:rounded-[3px] before:bg-amber-400",
      )}>
      {label ? (
        <>
          <div className="min-w-[120px] flex-1">
            <span id={labelId} className="t-md font-medium"><Marked text={label} /></span>
            {tags}
            {hint && <span className="t-xs mt-px block text-[11.5px]"><Marked text={hint} /></span>}
          </div>
          {children && <div className="flex flex-wrap items-center justify-end gap-2">{children}</div>}
        </>
      ) : (
        <div className="min-w-0 basis-full">{children}</div>
      )}
      {below && <div className="basis-full">{below}</div>}
    </div>
  )
}

/**
 * A searchable block that is not a row, such as a whole card. Like a row,
 * search results draw it only when its entry in the area's rows file
 * matches.
 */
export function SettingsBlock({ id, children }: { id: string; children: ReactNode }) {
  const shown = useShown(id)
  if (!shown) return null
  return <div id={rowDomId(id)}><SectionErrorBoundary>{children}</SectionErrorBoundary></div>
}

const CALLOUT_TONES = {
  amber: "border-amber-400/30 bg-amber-400/[0.06] text-amber-200",
  red: "border-red-400/30 bg-red-400/[0.07] text-red-200",
  green: "border-accent/30 bg-accent/15 text-accent",
}

/** A warning or acknowledgment for a row's `below` slot. */
export function Callout({ tone, title, children }: { tone: keyof typeof CALLOUT_TONES; title?: string; children: ReactNode }) {
  return (
    <div className={cn("rounded-[10px] border px-3 py-2.5 text-xs", CALLOUT_TONES[tone])}>
      {title && <b className="mb-0.5 block font-semibold">{title}</b>}
      {children}
    </div>
  )
}

/** A validation error for a row's `below` slot. */
export function RowError({ children }: { children: ReactNode }) {
  return <p role="alert" className="text-[11.5px] text-red-300">{children}</p>
}

const BUTTON_KINDS = {
  default: "border-white/10 bg-white/5 text-slate-300 hover:bg-white/10",
  primary: "border-transparent bg-blue-500/15 text-blue-400 hover:bg-blue-500/25",
  solid: "border-transparent bg-blue-500 font-semibold text-white hover:bg-blue-600",
  danger: "border-red-400/30 bg-red-400/10 text-red-300 hover:bg-red-400/15",
  destructive: "border-transparent bg-red-500 font-semibold text-white hover:bg-red-600",
}

/** The small button rows, area headings and the dialogs use. */
export function RowButton({ kind = "default", className, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { kind?: keyof typeof BUTTON_KINDS }) {
  return (
    <button type="button" {...props}
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40",
        BUTTON_KINDS[kind], className,
      )} />
  )
}

/** A bare on/off switch for a row's control slot. */
export function RowSwitch({ label, checked, onChange, disabled }: {
  /** Read to screen readers; the row's own label is not tied to the switch. */
  label: string
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
}) {
  return (
    <input type="checkbox" role="switch" aria-label={label} className="toggle-switch" checked={checked} disabled={disabled}
      onChange={(event) => onChange(event.target.checked)} />
  )
}

/** Buttons an area puts in its heading, next to its name. Nothing in search results. */
export function AreaActions({ children }: { children: ReactNode }) {
  const { actionsSlot } = useAreaScope()
  return actionsSlot ? createPortal(children, actionsSlot) : null
}
