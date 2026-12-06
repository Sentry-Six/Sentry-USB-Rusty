import assert from "node:assert/strict"
import test from "node:test"
import { register } from "node:module"
import { act, createElement, StrictMode } from "react"
import { Window } from "happy-dom"

register(`data:text/javascript,${encodeURIComponent("export async function load(url, context, nextLoad) { return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : nextLoad(url, context) }")}`, import.meta.url)

// Made-up values only.
const CONFIG = { TESLA_BLE_VIN: "TESTVIN0000000001", BLE_KEEP_AWAKE_ENABLED: "yes", SENTRY_CASE: "1" }
const HOME = { home_lat: 10.5, home_lon: 20.25, home_radius_m: 150 }

class FakeSocket {
  static OPEN = 1
  readyState = 0
  close() {}
  send() {}
  addEventListener() {}
}

test("the Car area draws its four groups from the Pi's settings", async () => {
  const win = new Window({ url: "http://localhost/settings?area=car" })
  const values = {
    window: win, document: win.document, navigator: win.navigator, localStorage: win.localStorage,
    Element: win.Element, HTMLElement: win.HTMLElement, WebSocket: FakeSocket, IS_REACT_ACT_ENVIRONMENT: true,
  }
  const descriptors = Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const oldFetch = globalThis.fetch
  const writes: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (init?.method && init.method !== "GET") writes.push(url)
    if (url.startsWith("/api/setup/config")) return Response.json(CONFIG)
    if (url.startsWith("/api/config/preference")) return Response.json({})
    if (url === "/api/system/ble-enabled") return Response.json({ enabled: true })
    if (url === "/api/system/keep-accessory-config") return Response.json({ enabled: true, ...HOME })
    if (url === "/api/away-mode/config") return Response.json(HOME)
    return Response.json({})
  }) as typeof fetch

  const { createRoot } = await import("react-dom/client")
  const { resetConfigDraftForTests } = await import("@/lib/settings/configDraft")
  const { default: CarArea } = await import("@/pages/settings/areas/CarArea")
  resetConfigDraftForTests()
  const container = win.document.createElement("div")
  win.document.body.append(container)
  const root = createRoot(container as unknown as HTMLElement)
  try {
    await act(async () => root.render(createElement(StrictMode, {}, createElement(CarArea))))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    const text = container.textContent ?? ""
    for (const title of ["Bluetooth", "Keep the car awake", "Pi power", "Home"]) assert.match(text, new RegExp(title))
    assert.match(text, /Read car data over Bluetooth/)
    assert.match(text, /BLE Pairing/)
    assert.match(text, /While archiving/)
    // Bluetooth keep-awake with a VIN and a Sentry Mode choice: no warning, no error.
    assert.doesNotMatch(text, /Set “While archiving” to Bluetooth too/)
    assert.doesNotMatch(text, /required/)
    assert.match(text, /Force ON now/)
    assert.match(text, /Set\s*radius 150 m/)
    assert.deepEqual(writes, [])
  } finally {
    await act(async () => root.unmount())
    resetConfigDraftForTests()
    globalThis.fetch = oldFetch
    for (const [key, descriptor] of descriptors) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
    await win.happyDOM.close()
  }
})
