import assert from "node:assert/strict"
import test from "node:test"
import { act, createElement } from "react"
import { Window } from "happy-dom"
import { configDraft, resetConfigDraftForTests } from "../../../../lib/settings/configDraft.ts"
import SecurityArea from "../../../../pages/settings/areas/SecurityArea.tsx"
import { rows } from "../../../../pages/settings/areas/security.rows.ts"

test("web login shows the wizard's both-or-neither errors; privacy saves device counting and links the policies", async () => {
  const win = new Window({ url: "http://localhost/settings" })
  const values = { window: win, document: win.document, navigator: win.navigator, Element: win.Element, HTMLElement: win.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true }
  const descriptors = Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const oldFetch = globalThis.fetch
  const writes: { url: string; body: unknown }[] = []
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    if (init?.method === "PUT") writes.push({ url, body: JSON.parse(String(init.body)) })
    if (url === "/api/setup/config") return Response.json({ WEB_USERNAME: { value: "pi", active: true }, WEB_PASSWORD: { value: "secret", active: true } })
    if (url === "/api/config/preference") return Response.json({ analytics_opt_in: true })
    return Response.json({})
  }
  resetConfigDraftForTests()
  const { createRoot } = await import("react-dom/client")
  const container = win.document.createElement("div") as unknown as HTMLElement
  win.document.body.append(container as never)
  const root = createRoot(container)
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
  const text = () => container.textContent ?? ""
  try {
    await act(async () => root.render(createElement(SecurityArea)))
    await settle()
    await settle()
    const labels = [...container.querySelectorAll('[role="group"] .t-md')].map((label) => label.textContent)
    for (const row of rows.filter((entry) => entry.id !== "legal")) assert.ok(labels.includes(row.label), `row ${row.label} is drawn`)
    assert.match(text(), /Leave empty to disable web auth/)
    assert.doesNotMatch(text(), /is required/)

    await act(async () => configDraft.stage("WEB_PASSWORD", ""))
    assert.match(text(), /Web Password is required when a Web Username is set\./)
    await act(async () => configDraft.stageMany({ WEB_USERNAME: "", WEB_PASSWORD: "secret" }))
    assert.match(text(), /Web Username is required when a Web Password is set\./)
    assert.equal(writes.length, 0, "web login is staged, not saved")

    const counting = container.querySelector('[aria-label="Device counting"]') as unknown as HTMLInputElement
    assert.equal(counting.checked, true)
    await act(async () => counting.click())
    await settle()
    assert.deepEqual(writes.at(-1), { url: "/api/config/preference", body: { key: "analytics_opt_in", value: false } })

    const links = [...container.querySelectorAll("a")].map((link) => [link.textContent, link.getAttribute("href")])
    assert.deepEqual(links, [["Terms of Service", "https://sentry-six.com/terms"], ["Privacy Policy", "https://sentry-six.com/privacy"]])
    const see = [...container.querySelectorAll("button")].find((button) => button.textContent === "See the list")!
    await act(async () => (see as HTMLElement).click())
    assert.match(win.document.body.textContent ?? "", /Data we send, and when/)
    assert.match(win.document.body.textContent ?? "", /Phone push pairing/)
  } finally {
    await act(async () => root.unmount())
    resetConfigDraftForTests()
    globalThis.fetch = oldFetch
    for (const [key, descriptor] of descriptors) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
    win.close()
  }
})
