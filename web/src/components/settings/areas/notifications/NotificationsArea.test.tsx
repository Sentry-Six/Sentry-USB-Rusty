import assert from "node:assert/strict"
import test from "node:test"
import { act, createElement } from "react"
import { Window } from "happy-dom"
import { AreaScopeContext } from "../../rows/rowContext.ts"
import { resetConfigDraftForTests } from "../../../../lib/settings/configDraft.ts"
import NotificationsArea from "../../../../pages/settings/areas/NotificationsArea.tsx"
import { rows } from "../../../../pages/settings/areas/notifications.rows.ts"
import { EVENTS, SERVICES, eventOn, serviceState } from "./services.ts"

test("a service is On only with every required field, and partial with some", () => {
  const telegram = SERVICES.find((service) => service.id === "telegram")!
  assert.equal(serviceState(telegram, {}), "off")
  assert.equal(serviceState(telegram, { TELEGRAM_CHAT_ID: "1" }), "partial")
  assert.equal(serviceState(telegram, { TELEGRAM_CHAT_ID: "1", TELEGRAM_BOT_TOKEN: "t" }), "on")
  const ntfy = SERVICES.find((service) => service.id === "ntfy")!
  assert.equal(serviceState(ntfy, { NTFY_TOKEN: "x" }), "off", "optional fields alone do not turn a service on")
})

test("event switches read the notify_* preferences, on unless set to false", () => {
  assert.equal(EVENTS.length, 11)
  assert.equal(eventOn(undefined), true)
  assert.equal(eventOn("false"), false)
  assert.equal(eventOn(false), false)
  assert.equal(eventOn("true"), true)
})

interface Write { method: string; url: string; body: unknown }

async function render(config: Record<string, string>, prefs: Record<string, unknown>, run: (dom: {
  container: HTMLElement; slot: HTMLElement; writes: Write[]; win: Window; settle: () => Promise<void>
}) => Promise<void>) {
  const win = new Window({ url: "http://localhost/settings" })
  const values = { window: win, document: win.document, navigator: win.navigator, Element: win.Element, HTMLElement: win.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true }
  const descriptors = Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const oldFetch = globalThis.fetch
  const writes: Write[] = []
  let file = { ...config }
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    const method = init?.method ?? "GET"
    if (method !== "GET") {
      const body = init?.body ? JSON.parse(String(init.body)) : null
      writes.push({ method, url, body })
      if (url === "/api/setup/config") file = body
    }
    if (url === "/api/setup/config") return Response.json(Object.fromEntries(Object.entries(file).map(([key, value]) => [key, { value, active: true }])))
    if (url === "/api/config/preference") return Response.json(prefs)
    if (url === "/api/notifications/paired-devices") return Response.json({ devices: [] })
    return Response.json({})
  }
  resetConfigDraftForTests()
  const { createRoot } = await import("react-dom/client")
  const container = win.document.createElement("div") as unknown as HTMLElement
  const slot = win.document.createElement("div") as unknown as HTMLElement
  win.document.body.append(slot as never, container as never)
  const root = createRoot(container)
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
  try {
    await act(async () => root.render(createElement(AreaScopeContext.Provider, { value: { area: "notifications", filter: null, actionsSlot: slot } },
      createElement(NotificationsArea))))
    await settle()
    await settle()
    await run({ container, slot, writes, win, settle })
  } finally {
    await act(async () => root.unmount())
    resetConfigDraftForTests()
    globalThis.fetch = oldFetch
    for (const [key, descriptor] of descriptors) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
    win.close()
  }
}

function byLabel(container: HTMLElement, label: string): HTMLElement {
  const found = container.querySelector(`[aria-label="${label}"]`) as HTMLElement | null
  assert.ok(found, `missing ${label}`)
  return found
}

test("a half-filled service is held with the wizard's error; completing it saves both fields", async () => render(
  { TELEGRAM_CHAT_ID: "42" }, {},
  async ({ container, writes, win, settle }) => {
    assert.match(container.textContent ?? "", /Complete all required fields for Telegram\./, "a saved partial fill shows its error")
    await act(async () => byLabel(container, "Pushover").click())
    const field = (id: string) => container.querySelector(`input[id$="-${id}"]`) as unknown as HTMLInputElement
    const type = async (input: HTMLInputElement, value: string) => {
      await act(async () => {
        input.focus()
        Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, value)
        input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event)
      })
    }
    await type(field("PUSHOVER_USER_KEY"), "user")
    await act(async () => field("PUSHOVER_USER_KEY").blur())
    await settle()
    assert.equal(writes.length, 0, "a partial fill is not saved")
    assert.match(container.textContent ?? "", /Complete all required fields for Pushover\./)
    await type(field("PUSHOVER_APP_KEY"), "app")
    await act(async () => field("PUSHOVER_APP_KEY").blur())
    await settle()
    const save = writes.find((write) => write.url === "/api/setup/config")
    assert.ok(save, "the completed service is saved")
    const body = save.body as Record<string, string>
    assert.equal(body.PUSHOVER_USER_KEY, "user")
    assert.equal(body.PUSHOVER_APP_KEY, "app")
    assert.equal(body.PUSHOVER_ENABLED, "true")
    assert.doesNotMatch(container.textContent ?? "", /Complete all required fields for Pushover\./)
  },
))

test("event switches save their notify_* preference; the area action sends a test", async () => render(
  { MOBILE_PUSH_ENABLED: "true" }, { notify_drives: "true" },
  async ({ container, slot, writes, settle }) => {
    const drives = byLabel(container, "New drives") as unknown as HTMLInputElement
    assert.equal(drives.checked, true)
    await act(async () => drives.click())
    await settle()
    assert.deepEqual(writes.at(-1), { method: "PUT", url: "/api/config/preference", body: { key: "notify_drives", value: "false" } })
    const send = [...slot.querySelectorAll("button")].find((button) => button.textContent === "Send a test")
    assert.ok(send)
    await act(async () => (send as HTMLElement).click())
    await settle()
    assert.equal(writes.at(-1)?.url, "/api/notifications/test")
    assert.equal(send.textContent, "Test sent")
  },
))

test("every row the area draws is listed for search", async () => render({}, {}, async ({ container }) => {
  const labels = [...container.querySelectorAll('[role="group"] .t-md')].map((label) => label.textContent)
  for (const row of rows) assert.ok(labels.includes(row.label), `row ${row.label} is drawn`)
  assert.equal(new Set(rows.map((row) => row.id)).size, rows.length)
}))
