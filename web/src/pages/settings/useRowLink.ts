import { useEffect } from "react"
import type { SetURLSearchParams } from "react-router-dom"
import { rowDomId } from "@/components/settings/rows/rowContext"

/** How long a linked row may take to appear (its area loads on demand). */
const WAIT_MS = 4000
const FLASH_MS = 2400

/**
 * `?row=<id>` beside `?area=`: once that row is drawn, scrolls to it (opening
 * the Advanced group it sits in), lights it briefly, then drops `row` from
 * the link. A row the area does not draw is given up on quietly.
 */
export function useRowLink(params: URLSearchParams, setParams: SetURLSearchParams, ready: boolean) {
  const row = params.get("row")
  useEffect(() => {
    if (!row || !ready) return
    let stopped = false
    const started = Date.now()
    const drop = () => {
      setParams((current) => {
        const next = new URLSearchParams(current)
        next.delete("row")
        return next
      }, { replace: true })
    }
    const find = () => {
      if (stopped) return
      const element = document.getElementById(rowDomId(row))
      if (!element) {
        if (Date.now() - started < WAIT_MS) setTimeout(find, 60)
        else drop()
        return
      }
      const advanced = element.closest<HTMLElement>("[data-advanced-body].hidden")
      if (advanced) {
        const toggle = [...document.querySelectorAll<HTMLElement>("[aria-controls]")].find((button) => button.getAttribute("aria-controls") === advanced.id)
        toggle?.click()
      }
      // After the Advanced group has opened.
      setTimeout(() => {
        element.scrollIntoView?.({ block: "center", behavior: "smooth" })
        element.setAttribute("data-row-flash", "")
        // Not cleared with the effect: dropping `row` below ends the effect.
        setTimeout(() => element.removeAttribute("data-row-flash"), FLASH_MS)
        drop()
      }, 0)
    }
    find()
    return () => {
      stopped = true
    }
  }, [row, ready, setParams])
}
