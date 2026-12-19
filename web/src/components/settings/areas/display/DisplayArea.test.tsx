import assert from "node:assert/strict"
import test from "node:test"
import { act, createElement } from "react"
import { Window } from "happy-dom"
import { HOLIDAY_THEME_EVENT, holidayClock } from "../../../../lib/holiday.ts"
import { configDraft, resetConfigDraftForTests } from "../../../../lib/settings/configDraft.ts"
import DisplayArea from "../../../../pages/settings/areas/DisplayArea.tsx"
import { rows } from "../../../../pages/settings/areas/display.rows.ts"
import { resolvedUnits, unitUpdates } from "./units.ts"

test("unset units follow the temperature, as lib/units.ts reads them", () => {
  assert.deepEqual(resolvedUnits({}), { TEMPERATURE_UNIT: "C", DRIVE_MAP_UNIT: "km", PRESSURE_UNIT: "bar", SYSTEM_TEMPERATURE_UNIT: "C" })
  assert.deepEqual(resolvedUnits({ TEMPERATURE_UNIT: "F", PRESSURE_UNIT: "bar" }),
    { TEMPERATURE_UNIT: "F", DRIVE_MAP_UNIT: "mi", PRESSURE_UNIT: "bar", SYSTEM_TEMPERATURE_UNIT: "F" })
})

test("changing one unit pins the unset ones, so nothing else moves", () => {
  assert.deepEqual(unitUpdates({ DRIVE_MAP_UNIT: "mi" }, "TEMPERATURE_UNIT", "F"),
    { PRESSURE_UNIT: "bar", SYSTEM_TEMPERATURE_UNIT: "C", TEMPERATURE_UNIT: "F" })
  assert.deepEqual(unitUpdates({ TEMPERATURE_UNIT: "C", DRIVE_MAP_UNIT: "km", PRESSURE_UNIT: "psi", SYSTEM_TEMPERATURE_UNIT: "C" }, "PRESSURE_UNIT", "bar"),
    { PRESSURE_UNIT: "bar" })
})

test("the area stages a unit for the bar to save and lists every row for search", async () => {
  const win = new Window({ url: "http://localhost/settings" })
  const values = { window: win, document: win.document, navigator: win.navigator, Element: win.Element, HTMLElement: win.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true }
  const descriptors = Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const oldFetch = globalThis.fetch
  const writes: { url: string; body: Record<string, string> }[] = []
  let file: Record<string, string> = { TIME_ZONE: "America/Edmonton" }
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body))
      writes.push({ url, body })
      if (url === "/api/setup/config") file = body
    }
    if (url === "/api/setup/config") return Response.json(Object.fromEntries(Object.entries(file).map(([key, value]) => [key, { value, active: true }])))
    return Response.json({})
  }
  resetConfigDraftForTests()
  const oldNow = holidayClock.now
  holidayClock.now = () => new Date(2026, 11, 6)
  const { createRoot } = await import("react-dom/client")
  const container = win.document.createElement("div") as unknown as HTMLElement
  win.document.body.append(container as never)
  const root = createRoot(container)
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
  try {
    await act(async () => root.render(createElement(DisplayArea)))
    await settle()
    await settle()
    const labels = [...container.querySelectorAll('[role="group"] .t-md')].map((label) => label.textContent)
    for (const row of rows) assert.ok(labels.includes(row.label), `row ${row.label} is drawn`)
    assert.match(container.textContent ?? "", /36–45 psi|2\.48–3\.10 bar/)

    const fahrenheit = [...container.querySelectorAll("button")].find((button) => button.textContent === "°F")!
    await act(async () => (fahrenheit as HTMLElement).click())
    await settle()
    // The choice waits in the draft; the page's bar saves it.
    assert.equal(writes.find((write) => write.url === "/api/setup/config"), undefined)
    await act(async () => { await configDraft.saveStaged() })
    await settle()
    const save = writes.find((write) => write.url === "/api/setup/config")
    assert.ok(save)
    assert.equal(save.body.TEMPERATURE_UNIT, "F")
    assert.equal(save.body.DRIVE_MAP_UNIT, "km", "distance stays where it was")
    assert.equal(save.body.PRESSURE_UNIT, "bar")
    assert.equal(save.body.TIME_ZONE, "America/Edmonton")
  } finally {
    await act(async () => root.unmount())
    resetConfigDraftForTests()
    holidayClock.now = oldNow
    globalThis.fetch = oldFetch
    for (const [key, descriptor] of descriptors) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
    win.close()
  }
})

test("the Christmas and New Year switches show all year, read on in their season, and save as preferences", async () => {
  const win = new Window({ url: "http://localhost/settings" })
  const values = { window: win, document: win.document, navigator: win.navigator, Element: win.Element, HTMLElement: win.HTMLElement, CustomEvent: win.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true }
  const descriptors = Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const oldFetch = globalThis.fetch
  const oldNow = holidayClock.now
  const prefWrites: unknown[] = []
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    if (url === "/api/config/preference" && init?.method === "PUT") prefWrites.push(JSON.parse(String(init.body)))
    if (url === "/api/setup/config") return Response.json({})
    return Response.json({})
  }
  let changed = 0
  win.addEventListener(HOLIDAY_THEME_EVENT, () => { changed++ })
  resetConfigDraftForTests()
  const { createRoot } = await import("react-dom/client")
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
  const draw = async (date: Date) => {
    holidayClock.now = () => date
    const container = win.document.createElement("div") as unknown as HTMLElement
    win.document.body.append(container as never)
    const root = createRoot(container)
    await act(async () => root.render(createElement(DisplayArea)))
    await settle()
    return { container, root }
  }
  const themeSwitch = (container: HTMLElement, label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
  try {
    const july = await draw(new Date(2026, 6, 4))
    assert.equal(themeSwitch(july.container, "Christmas theme")!.checked, false, "shown all year, off out of season")
    assert.equal(themeSwitch(july.container, "New Year theme")!.checked, false)
    await act(async () => july.root.unmount())

    const december = await draw(new Date(2026, 11, 1))
    const toggle = themeSwitch(december.container, "Christmas theme")
    assert.ok(toggle)
    assert.equal(toggle.checked, true, "on in its season with no choice made")
    assert.equal(themeSwitch(december.container, "New Year theme")!.checked, false)
    // Only one theme shows at a time: New Year on turns Christmas off.
    await act(async () => themeSwitch(december.container, "New Year theme")!.click())
    await settle()
    assert.deepEqual(prefWrites, [{ key: "new_year_theme", value: "enabled" }, { key: "holiday_theme", value: "disabled" }])
    assert.equal(themeSwitch(december.container, "Christmas theme")!.checked, false)
    assert.equal(themeSwitch(december.container, "New Year theme")!.checked, true)
    assert.ok(changed >= 1, "the theme hears about the change")
    // Turning one off leaves the other as it is.
    await act(async () => themeSwitch(december.container, "New Year theme")!.click())
    await settle()
    assert.deepEqual(prefWrites.at(-1), { key: "new_year_theme", value: "disabled" })
    assert.equal(prefWrites.length, 3)
    assert.equal(toggle.checked, false)
    await act(async () => december.root.unmount())
  } finally {
    resetConfigDraftForTests()
    holidayClock.now = oldNow
    globalThis.fetch = oldFetch
    for (const [key, descriptor] of descriptors) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
    win.close()
  }
})
