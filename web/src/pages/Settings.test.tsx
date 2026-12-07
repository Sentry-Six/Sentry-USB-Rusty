import assert from "node:assert/strict"
import test from "node:test"
import { act, createElement, type ReactNode } from "react"
import { MemoryRouter, useLocation } from "react-router-dom"
import { Window } from "happy-dom"
import { AreaScopeContext, type AreaScope } from "../components/settings/rows/rowContext.ts"
import { AdvancedGroup, SettingRow, SettingsBlock, SettingsGroup } from "../components/settings/rows/SettingsRows.tsx"
import { configDraft, resetConfigDraftForTests } from "../lib/settings/configDraft.ts"
import Settings from "./Settings.tsx"

const FILE = {
  ARCHIVE_SYSTEM: "nfs", ARCHIVE_SERVER: "nas.local", SHARE_NAME: "/USB", CAM_SIZE: "128G", USE_EXFAT: "true",
  WEB_USERNAME: "pi", WEB_PASSWORD: "secret", TIME_ZONE: "America/Edmonton", HOME_ASSISTANT_ENABLED: "false",
}

interface Page {
  container: HTMLElement
  document: Document
  /** Requests that changed something, as "METHOD url". */
  writes: string[]
  /** What the Pi answers the free-space check with. */
  preflight: { ok: boolean; error?: string }
  render: (node: ReactNode) => Promise<void>
  /** Waits for lazy modules and fetches to settle. */
  settle: () => Promise<void>
  click: (label: string) => Promise<void>
  type: (input: HTMLInputElement, value: string) => Promise<void>
  text: () => string
}

/** The cards an area borrows may open the Pi's live channel; here it never connects. */
class QuietSocket {
  readyState = 0
  close() {}
  send() {}
  addEventListener() {}
  removeEventListener() {}
}

async function page(width: number, run: (page: Page) => Promise<void>) {
  const win = new Window({ url: "http://localhost/settings", width, height: 900 })
  const values = {
    window: win, document: win.document, navigator: win.navigator, sessionStorage: win.sessionStorage,
    localStorage: win.localStorage, Element: win.Element, HTMLElement: win.HTMLElement, WebSocket: QuietSocket,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const descriptors = Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const oldFetch = globalThis.fetch
  const state: Pick<Page, "writes" | "preflight"> = { writes: [], preflight: { ok: true } }
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    if (init?.method && init.method !== "GET") state.writes.push(`${init.method} ${url}`)
    if (url === "/api/setup/config") return Response.json(Object.fromEntries(Object.entries(FILE).map(([key, value]) => [key, { value, active: true }])))
    if (url === "/api/setup/preflight") return Response.json(state.preflight)
    if (url === "/api/system/version") return Response.json({ version: "2026.49.4" })
    return Response.json({})
  }
  resetConfigDraftForTests()
  const { createRoot } = await import("react-dom/client")
  const container = win.document.createElement("div") as unknown as HTMLElement
  win.document.body.append(container as never)
  const root = createRoot(container)
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
  try {
    await run({
      container, document: win.document as unknown as Document,
      get writes() { return state.writes },
      get preflight() { return state.preflight },
      set preflight(value) { state.preflight = value },
      render: async (node) => { await act(async () => root.render(node)); await settle(); await settle() },
      settle,
      click: async (label) => {
        const button = [...(win.document as unknown as Document).querySelectorAll("button, a")].find(item => item.textContent?.trim() === label)
        assert.ok(button, `expected a "${label}" button`)
        await act(async () => (button as HTMLElement).click())
        await settle()
      },
      type: async (input, value) => {
        await act(async () => {
          Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, value)
          input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event)
        })
        await settle()
      },
      text: () => (win.document as unknown as Document).body.textContent ?? "",
    })
  } finally {
    await act(async () => root.unmount())
    resetConfigDraftForTests()
    globalThis.fetch = oldFetch
    for (const [key, descriptor] of descriptors) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
    win.close()
  }
}

const settings = (url: string) => createElement(MemoryRouter, { initialEntries: [url] }, createElement(Settings))

test("rows show their setting's tags and staged mark, and groups count the rows inside", async () => page(1400, async (dom) => {
  const whole: AreaScope = { area: "footage", filter: null, actionsSlot: null }
  const area = (scope: AreaScope) => createElement(AreaScopeContext.Provider, { value: scope },
    createElement(SettingsGroup, { title: "Drives the car sees" },
      createElement(SettingRow, { settingKey: "CAM_SIZE", label: "Dashcam", below: "Large dashcam sizes leave very little room for snapshots." }, createElement("input", { "aria-label": "Dashcam" })),
      createElement(SettingRow, { settingKey: "DRIVE_MAP_ENABLED", label: "Map drives after archive" })),
    createElement(SettingsGroup, { title: "Nothing here", children: null }),
    createElement(AdvancedGroup, {},
      createElement(SettingRow, { settingKey: "SNAPSHOT_INTERVAL", label: "Snapshot interval", hint: "About 2 min shorter than the car's Recent Clips retention" }),
      createElement(SettingRow, { id: "root-size", label: "Root size" }, "Locked after first setup")),
    createElement(SettingsBlock, { id: "repair", children: createElement("p", {}, "A whole card") }))
  await dom.render(area(whole))

  const row = (label: string) => [...dom.container.querySelectorAll("[role=group]")].find(item => item.textContent?.startsWith(label))
  assert.equal(row("Dashcam")?.textContent, "DashcamRestartErases driveLarge dashcam sizes leave very little room for snapshots.")
  assert.equal(row("Map drives after archive")?.textContent, "Map drives after archive", "a live setting carries no tag")
  assert.equal(row("Dashcam")?.getAttribute("aria-labelledby"), row("Dashcam")?.querySelector("span")?.id)

  const sections = [...dom.container.querySelectorAll("section")]
  assert.deepEqual(sections.map(section => section.classList.contains("hidden")), [false, true, false], "a group with no rows hides itself")
  assert.equal(sections[0].querySelector("h3")?.textContent, "Drives the car sees")

  const advanced = sections[2].querySelector("button")!
  assert.equal(advanced.textContent?.trim(), "Advanced · 2")
  assert.equal(advanced.getAttribute("aria-expanded"), "false")
  assert.ok(row("Snapshot interval")?.closest(".hidden"), "its rows wait, mounted, until it is opened")
  await dom.click("Advanced · 2")
  assert.equal(advanced.getAttribute("aria-expanded"), "true")
  assert.equal(row("Snapshot interval")?.closest(".hidden"), null)

  assert.equal(row("Dashcam")?.getAttribute("data-changed"), null)
  await act(async () => configDraft.stage("CAM_SIZE", "200"))
  assert.equal(row("Dashcam")?.getAttribute("data-changed"), "true", "a staged change marks its row")
  assert.equal(row("Snapshot interval")?.getAttribute("data-changed"), null)

  // In search results only the matching rows are drawn, with the match marked.
  let counted = 0
  const results: AreaScope = {
    area: "footage", actionsSlot: null, filter: { query: "snap", ids: new Set(["SNAPSHOT_INTERVAL", "repair"]) },
    countRow: () => { counted++; return () => { counted-- } },
  }
  await dom.render(area(results))
  assert.deepEqual([...dom.container.querySelectorAll("[role=group]")].map(item => item.textContent),
    ["Snapshot intervalAbout 2 min shorter than the car's Recent Clips retention"])
  assert.equal(dom.container.querySelector("mark")?.textContent, "Snap")
  assert.equal(dom.container.querySelector("h3"), null, "no group titles")
  assert.equal([...dom.container.querySelectorAll("button")].some(button => button.textContent?.includes("Advanced")), false)
  assert.ok(dom.container.textContent?.includes("A whole card"))
  assert.equal(counted, 2, "each drawn row counts as a result")
  await dom.render(area({ ...results, filter: { query: "snap", ids: new Set(["SNAPSHOT_INTERVAL"]) } }))
  assert.equal(dom.container.textContent?.includes("A whole card"), false)
  assert.equal(counted, 1)
}))

test("an old tab link opens the area that took its place, beside the list of nine", async () => page(1400, async (dom) => {
  await dom.render(settings("/settings?tab=Notifications+%26+Community"))
  const nav = [...dom.container.querySelectorAll("nav button")]
  assert.deepEqual(nav.map(button => button.querySelector("span span")?.textContent), [
    "Footage & Archive", "Car", "Network & Remote Access", "Notifications", "Integrations", "Display & Units", "Updates",
    "Security & Privacy", "System & Maintenance",
  ])
  assert.equal(nav.find(button => button.getAttribute("aria-current") === "page")?.textContent?.startsWith("Integrations"), true)
  assert.equal(dom.container.querySelector("#settings-area-title")?.textContent, "Integrations")
  assert.ok(dom.text().includes("Lock Chimes"), "the area's own module is loaded and shows the old tab's card")
  assert.ok(nav[0].textContent?.includes("NFS 3"), "each area has a live summary")
  assert.ok(nav[4].textContent?.includes("Home Assistant off"))
  assert.equal(dom.container.querySelector("h1"), null)
}))

test("an old wizard-step link opens the area and row holding that step, lit, and drops the row from the link", async () => {
  let location = ""
  const Spy = () => { location = useLocation().search; return null }
  const at = (url: string) => createElement(MemoryRouter, { initialEntries: [url] }, createElement(Settings), createElement(Spy))
  await page(1400, async (dom) => {
    await dom.render(at("/settings?wizard=advanced"))
    assert.equal(dom.container.querySelector("#settings-area-title")?.textContent, "System & Maintenance")
    assert.equal(location, "?area=system")
    assert.equal(dom.text().includes("Setup Wizard"), false, "the wizard is not offered")
  })
  await page(1400, async (dom) => {
    await dom.render(at("/settings?area=system&row=TEMPERATURE_WARNING"))
    await dom.settle()
    const row = dom.document.getElementById("setting-row-TEMPERATURE_WARNING")
    assert.ok(row, "the row has a DOM id from its search id")
    assert.equal(row.closest(".hidden"), null, "its Advanced group is opened")
    assert.equal(row.hasAttribute("data-row-flash"), true, "and it is lit")
    assert.equal(location, "?area=system")
  })
})

test("with no area in the link a wide screen opens the first one, and a narrow one shows the list", async () => {
  await page(1400, async (dom) => {
    await dom.render(settings("/settings?area=nope"))
    assert.equal(dom.container.querySelector("#settings-area-title")?.textContent, "Footage & Archive")
  })
  await page(390, async (dom) => {
    await dom.render(settings("/settings"))
    assert.equal(dom.container.querySelector("h1")?.textContent, "Settings")
    assert.equal(dom.container.querySelector("#settings-area-title"), null)
    assert.equal(dom.container.querySelectorAll("nav button").length, 9)

    await dom.click("IntegrationsHome Assistant off")
    assert.equal(dom.container.querySelector("#settings-area-title")?.textContent, "Integrations")
    assert.equal(dom.container.querySelector("nav"), null, "the area opens over the list")
    await dom.click("Settings")
    assert.equal(dom.container.querySelector("#settings-area-title"), null)
    assert.equal(dom.container.querySelectorAll("nav button").length, 9)
  })
})

test("search shows the matching rows under their area's name, and / focuses it", async () => page(1400, async (dom) => {
  await dom.render(settings("/settings?area=integrations"))
  const search = dom.container.querySelector<HTMLInputElement>("input[type=search]")!
  await act(async () => { dom.document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "/", bubbles: true })) })
  assert.equal(dom.document.activeElement, search)

  await dom.type(search, "lock chimes")
  await dom.settle()
  const results = dom.container.querySelector("[aria-label='Search results']")!
  assert.equal(results.querySelector("h2")?.textContent, "1 result")
  assert.deepEqual([...results.querySelectorAll("h3")].filter(heading => !heading.classList.contains("hidden")).map(heading => heading.textContent), ["Integrations"])
  assert.ok(results.textContent?.includes("Lock Chimes"))
  assert.equal(dom.container.querySelector("#settings-area-title"), null)
  assert.equal(dom.container.querySelector("nav [aria-current]"), null, "no area is marked open while searching")

  await dom.type(search, "no setting is called this")
  assert.equal(dom.container.querySelector("[aria-label='Search results'] h2")?.textContent, "0 results")

  await dom.type(search, "")
  assert.equal(dom.container.querySelector("#settings-area-title")?.textContent, "Integrations")
}))

test("staged changes wait in the pending bar, and the review shows what applying them means", async () => page(1400, async (dom) => {
  await dom.render(settings("/settings?area=integrations"))
  assert.equal(dom.container.querySelector("[aria-label='Changes to apply']"), null)

  await act(async () => configDraft.stageMany({ CAM_SIZE: "200", TIME_ZONE: "auto" }))
  const bar = dom.container.querySelector("[aria-label='Changes to apply']")!
  assert.ok(bar.textContent?.startsWith("2 changes to applyThe Pi restarts to apply them."))
  assert.deepEqual([...bar.querySelectorAll("button")].map(button => button.textContent?.trim()), ["Discard", "Review & apply"])
  const badges = [...dom.container.querySelectorAll("nav button")].map(button => button.querySelector("[aria-label$='to apply']")?.textContent ?? "")
  assert.deepEqual(badges, ["1", "", "", "", "", "1", "", "", ""], "each area shows how many of its settings are waiting")
  assert.deepEqual(dom.writes, [], "nothing is sent yet")

  // A drive size is among them: the data-loss confirmation, with its three ways out.
  await dom.click("Review & apply")
  const dialog = () => dom.document.querySelector("[role=dialog]")
  assert.equal(dialog()?.querySelector("h2")?.textContent, "Data Will Be Deleted")
  assert.ok(dialog()?.textContent?.includes("The following changes require drive images to be recreated. All data on the affected drives will be permanently lost."))
  assert.ok(dialog()?.textContent?.includes("Dashcam drive (live clips inside)"))
  assert.ok(dialog()?.textContent?.includes("Also applying 1 other change."))
  assert.deepEqual([...dialog()!.querySelectorAll("button")].map(button => button.textContent?.trim()).filter(Boolean),
    ["Cancel", "Skip Data-Affecting Changes", "Delete Data & Apply All"])

  // Skipping leaves the safe change, shown as a plain list.
  await dom.click("Skip Data-Affecting Changes")
  assert.equal(dialog()?.querySelector("h2")?.textContent, "Apply 1 change")
  assert.ok(dialog()?.textContent?.includes("Time zoneAmerica/Edmonton → Detect automatically"))
  assert.ok(dialog()?.textContent?.includes("Your data is safe. Setup will only update settings — the dashcam drive, snapshots, and other drives will be preserved."))
  assert.ok(dialog()?.textContent?.includes("The device may reboot during setup."))
  await dom.click("Cancel")
  assert.equal(dialog(), null)

  // The Pi has no room for the sizes asked for.
  dom.preflight = { ok: false, error: "Disk images need 200 GB but backingfiles has only 172 GB free (after safety reserve)." }
  await dom.click("Review & apply")
  assert.equal(dialog()?.querySelector("h2")?.textContent, "Not enough free space")
  assert.ok(dialog()?.textContent?.includes("Disk images need 200 GB but backingfiles has only 172 GB free"))
  const link = [...dialog()!.querySelectorAll("a")].find(anchor => anchor.textContent === "Open snapshot management →")
  assert.equal(link?.getAttribute("href"), "/snapshots")
  await dom.click("Back")

  // A setting that cannot be applied as it stands comes before everything else.
  await act(async () => configDraft.stageMany({ WEB_PASSWORD: "", CAM_SIZE: "200" }))
  await dom.click("Review & apply")
  assert.equal(dialog()?.querySelector("h2")?.textContent, "Fix these first")
  assert.ok(dialog()?.textContent?.includes("Web Password is required when a Web Username is set."))
  await dom.click("Back")

  assert.deepEqual(dom.writes.filter(write => write !== "POST /api/setup/preflight"), [], "reviewing saves nothing")
  await dom.click("Discard")
  assert.equal(dom.container.querySelector("[aria-label='Changes to apply']"), null)
  assert.deepEqual(configDraft.pending(), [])
}))

test("applying saves the whole draft, starts setup, and leaves nothing pending", async () => page(1400, async (dom) => {
  await dom.render(settings("/settings?area=integrations"))
  await act(async () => configDraft.stage("TIME_ZONE", "auto"))
  await dom.click("Review & apply")
  await dom.click("Apply & restart")
  assert.deepEqual(dom.writes, ["POST /api/setup/preflight", "POST /api/setup/preflight", "PUT /api/setup/config", "POST /api/setup/run"])
  assert.ok(dom.document.querySelector("[role=dialog][aria-label='Setup progress']"), "the setup progress takes over")
  assert.deepEqual(configDraft.pending(), [])
  assert.equal(configDraft.getState().original.TIME_ZONE, "auto")
}))

test("changes can be left for the next restart, which the page then shows until it happens", async () => page(1400, async (dom) => {
  await dom.render(settings("/settings?area=integrations"))
  assert.equal(dom.container.querySelector("[aria-label='Restart pending']"), null)

  // Erasing a drive is never left for later.
  await act(async () => configDraft.stage("CAM_SIZE", "200"))
  await dom.click("Review & apply")
  const buttons = () => [...dom.document.querySelectorAll("[role=dialog] button")].map(button => button.textContent?.trim())
  assert.equal(buttons().includes("Apply at next restart"), false)
  await dom.click("Cancel")
  await dom.click("Discard")

  await act(async () => configDraft.stage("TIME_ZONE", "auto"))
  await dom.click("Review & apply")
  await dom.click("Apply at next restart")
  assert.deepEqual(dom.writes.filter(write => write !== "POST /api/setup/preflight"),
    ["PUT /api/setup/config", "POST /api/setup/run-on-restart"])
  assert.equal(dom.document.querySelector("[role=dialog]"), null, "no setup run starts")
  assert.deepEqual(configDraft.pending(), [])

  const bar = dom.container.querySelector("[aria-label='Restart pending']")!
  assert.ok(bar.textContent?.startsWith("Restart pendingSaved changes apply when the Pi next starts."))
  await dom.click("Restart now")
  assert.equal(dom.writes.at(-1), "POST /api/setup/run")
  assert.ok(dom.document.querySelector("[role=dialog][aria-label='Setup progress']"))
  assert.equal(dom.container.querySelector("[aria-label='Restart pending']"), null)
}))

test("a setting the Pi takes at once waits for Save, and Save needs no restart", async () => page(1400, async (dom) => {
  await dom.render(settings("/settings?area=footage"))
  const box = dom.container.querySelector<HTMLInputElement>("input[aria-label='Snapshot interval']")!
  await dom.type(box, "1")
  await dom.type(box, "12")
  await dom.type(box, "1200")
  assert.equal(box.value, "1200")
  assert.deepEqual(dom.writes, [], "nothing reaches the Pi while typing")
  assert.equal(dom.container.querySelector("[aria-label='Changes to apply']"), null, "and nothing waits for a restart")
  assert.equal(dom.container.querySelector("[aria-label='Unsaved changes']")?.textContent, "1 unsaved changeDiscardSave")

  await act(async () => { box.dispatchEvent(new (dom.document.defaultView as unknown as { FocusEvent: typeof FocusEvent }).FocusEvent("focusout", { bubbles: true })) })
  await dom.settle()
  assert.deepEqual(dom.writes, [], "leaving the box saves nothing either")

  await dom.click("Save")
  await dom.settle()
  assert.deepEqual(dom.writes, ["PUT /api/setup/config"])
  assert.equal(configDraft.getState().original.SNAPSHOT_INTERVAL, "1200")
  assert.equal(dom.container.querySelector("[aria-label='Unsaved changes']"), null)
}))

test("the hostname is checked when its box is left, then saved from the bar", async () => page(1400, async (dom) => {
  await dom.render(settings("/settings?area=network"))
  const box = dom.container.querySelector<HTMLInputElement>("input[aria-label='Device hostname']")!
  const leave = async () => {
    await act(async () => { box.dispatchEvent(new (dom.document.defaultView as unknown as { FocusEvent: typeof FocusEvent }).FocusEvent("focusout", { bubbles: true })) })
    await dom.settle()
  }

  // A name the Pi could not take is flagged and never sent.
  await dom.type(box, "my pi")
  assert.ok(dom.text().includes("Letters, numbers and hyphens only."))
  await leave()
  assert.deepEqual(dom.writes, [])
  assert.equal(box.value, "", "the box goes back to the saved name")

  await dom.type(box, "garage-pi")
  assert.deepEqual(dom.writes, [], "nothing is sent while typing")
  await leave()
  assert.deepEqual(dom.writes, [], "it waits for Save")
  assert.equal(dom.container.querySelector("a[href='http://garage-pi.local']"), null)
  await dom.click("Save")
  await dom.settle()
  assert.deepEqual(dom.writes, ["PUT /api/setup/config"])
  assert.equal(configDraft.getState().original.SENTRYUSB_HOSTNAME, "garage-pi")
  assert.equal(dom.container.querySelector("[aria-label='Changes to apply']"), null, "no restart is needed")
  assert.equal(dom.container.querySelector("a[href='http://garage-pi.local']")?.textContent, "garage-pi.local")
}))
