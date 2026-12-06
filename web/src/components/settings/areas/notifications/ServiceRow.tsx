import { useId, useState, type FocusEvent } from "react"
import { ChevronRightIcon } from "@/components/icons"
import { RowError, SettingRow } from "@/components/settings/rows/SettingsRows"
import { Pill } from "@/components/ui/Pill"
import { useConfigDraft } from "@/lib/settings/configDraft"
import { cn } from "@/lib/utils"
import { ServiceInput } from "./fields"
import { missingFields, partialError, serviceRowId, serviceState, type Service } from "./services"

/**
 * One notification service: On while its required fields are filled,
 * expandable to its fields. The fields are saved together when focus
 * leaves them; a half-filled service is not saved and shows the wizard's
 * error until it is completed or cleared.
 */
export function ServiceRow({ service }: { service: Service }) {
  const store = useConfigDraft()
  const [typed, setTyped] = useState<Record<string, string>>({})
  const [held, setHeld] = useState(false)
  const [opened, setOpened] = useState<boolean | null>(null)
  const panelId = useId()
  const ready = store.status === "ready"

  const values: Record<string, string> = Object.fromEntries(
    service.fields.map((field) => [field.key, typed[field.key] ?? store.draft[field.key] ?? ""]),
  )
  const savedState = serviceState(service, store.draft)
  const state = serviceState(service, values)
  const open = opened ?? savedState === "partial"
  const showError = state === "partial" && (held || savedState === "partial")
  const missing = showError ? missingFields(service, values) : new Set<string>()

  function commit(event: FocusEvent<HTMLDivElement>) {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    const changes = Object.fromEntries(Object.entries(typed).filter(([key, value]) => value !== (store.draft[key] ?? "")))
    if (Object.keys(changes).length === 0) {
      setTyped({})
      return
    }
    if (state === "partial") {
      setHeld(true)
      return
    }
    setHeld(false)
    void store.setLiveMany(changes).then((saved) => {
      if (!saved) return
      setTyped((current) => Object.fromEntries(Object.entries(current).filter(([key, value]) => changes[key] !== value)))
    })
  }

  return (
    <SettingRow id={serviceRowId(service)} label={service.label}
      below={open && (
        <div id={panelId} onBlur={commit} className="flex flex-col gap-2 pb-1">
          <div className="grid gap-2.5 sm:grid-cols-2">
            {service.fields.map((field) => (
              <ServiceInput key={field.key} id={`${panelId}-${field.key}`} label={field.label} value={values[field.key]}
                placeholder={field.placeholder} secret={field.secret} bad={missing.has(field.key)} disabled={!ready}
                onChange={(next) => setTyped((current) => ({ ...current, [field.key]: next }))} />
            ))}
          </div>
          {showError && <RowError>{partialError(service)}</RowError>}
        </div>
      )}>
      <Pill kind={savedState === "on" ? "accent" : "slate"}>{savedState === "on" ? "On" : "Off"}</Pill>
      <button type="button" aria-label={service.label} aria-expanded={open} aria-controls={open ? panelId : undefined}
        onClick={() => setOpened(!open)}
        className="rounded-md p-1 text-slate-500 hover:bg-white/5 hover:text-slate-300">
        <ChevronRightIcon className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-90")} />
      </button>
    </SettingRow>
  )
}
