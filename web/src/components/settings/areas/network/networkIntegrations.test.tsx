import assert from "node:assert/strict"
import test from "node:test"
import { act, createElement, type ReactNode } from "react"
import { MemoryRouter } from "react-router-dom"
import { Window } from "happy-dom"
import { configDraft, resetConfigDraftForTests } from "../../../../lib/settings/configDraft.ts"
import { HotspotRows } from "./HotspotRows.tsx"
import { TravelModeRows } from "./TravelModeRows.tsx"
import IntegrationsArea from "../../../../pages/settings/areas/IntegrationsArea.tsx"

interface Harness {
  container: HTMLElement
  writes: { url: string; body: string }[]
  render: (node: ReactNode) => Promise<void>
  settle: () => Promise<void>
  switchFor: (label: string) => HTMLInputElement
  type: (input: HTMLInputElement, value: string) => Promise<void>
  text: () => string
}

/** Cards that open the Pi's live channel get one that never connects. */
class QuietSocket {
  readyState = 0
  close() {}
  send() {}
  addEventListener() {}
  removeEventListener() {}
}

async function harness(
  config: Record<string, string>,
  prefs: Record<string, string>,
  reply: (url: string) => unknown,
  run: (h: Harness) => Promise<void>,
) {
  const win = new Window({ url: "http://localhost/settings" })
  const values = {
    window: win, document: win.document, navigator: win.navigator, localStorage: win.localStorage,
    Element: win.Element, HTMLElement: win.HTMLElement, CustomEvent: win.CustomEvent, WebSocket: QuietSocket, IS_REACT_ACT_ENVIRONMENT: true,
  }
  const descriptors = Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const oldFetch = globalThis.fetch
  const writes: Harness["writes"] = []
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    if (init?.method && init.method !== "GET") writes.push({ url: `${init.method} ${url}`, body: String(init.body ?? "") })
    if (url === "/api/setup/config") return Response.json(Object.fromEntries(Object.entries(config).map(([key, value]) => [key, { value, active: true }])))
    if (url === "/api/config/preference") return Response.json(prefs)
    return Response.json(reply(url) ?? {})
  }
  resetConfigDraftForTests()
  const { createRoot } = await import("react-dom/client")
  const container = win.document.createElement("div") as unknown as HTMLElement
  win.document.body.append(container as never)
  const root = createRoot(container)
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
  try {
    await run({
      container, writes,
      render: async (node) => {
        await act(async () => root.render(createElement(MemoryRouter, {}, node)))
        await settle()
        await settle()
      },
      settle,
      switchFor: (label) => {
        const input = container.querySelector(`input[role="switch"][aria-label="${label}"]`)
        assert.ok(input, `expected a ${label} switch`)
        return input as HTMLInputElement
      },
      type: async (input, value) => {
        await act(async () => {
          Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, value)
          input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event)
        })
        await settle()
      },
      text: () => container.textContent ?? "",
    })
  } finally {
    await act(async () => root.unmount())
    resetConfigDraftForTests()
    globalThis.fetch = oldFetch
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    win.close()
  }
}

const PASSWORD_ERROR = "WiFi Access Point password must be at least 8 characters."

test("the hotspot switch stages the wizard's keys and checks the password inline", async () => harness({}, {}, () => ({}), async (h) => {
  await h.render(createElement(HotspotRows))
  assert.equal(h.switchFor("WiFi access point").checked, false)
  assert.equal(h.container.querySelector('input[aria-label="Access point name"]'), null)

  await act(async () => h.switchFor("WiFi access point").click())
  assert.equal(configDraft.getState().draft.AP_SSID, "SENTRYUSB WIFI")
  assert.ok(h.text().includes(PASSWORD_ERROR))

  await h.type(h.container.querySelector('input[aria-label="Access point password"]') as HTMLInputElement, "12345678")
  assert.ok(!h.text().includes(PASSWORD_ERROR))

  await act(async () => h.switchFor("WiFi access point").click())
  const { draft } = configDraft.getState()
  assert.deepEqual([draft.AP_SSID, draft.AP_PASS, draft.AP_IP], ["", "", ""])
  assert.deepEqual(h.writes, [], "restart settings are staged, not saved")
}))

test("Travel Mode switches are locked while an archive runs", async () => harness({}, {}, (url) => url.endsWith("/drives/status")
  ? { archiving: true }
  : url.endsWith("/travel-mode/status") ? { enabled: false, half_snapshots: false, fast_retry: false, snapshot_interval_sec: 3480 } : {}, async (h) => {
  await h.render(createElement(TravelModeRows))
  assert.equal(h.switchFor("Travel Mode").disabled, true)
  assert.equal(h.switchFor("Retry quickly after failures").disabled, true)
  assert.ok(h.text().includes("wait for it to finish to change Travel Mode"))
  assert.ok(h.text().includes("Every 58 min") && h.text().includes("Every 29 min"))
}))

test("Community switches save preferences and both off shows the wizard's note", async () => harness(
  { HOME_ASSISTANT_ENABLED: "false" },
  { community_wraps_enabled: "disabled", community_chimes_enabled: "disabled" },
  () => ({}),
  async (h) => {
    let events = 0
    window.addEventListener("community-prefs-changed", () => { events++ })
    await h.render(createElement(IntegrationsArea))
    assert.equal(h.switchFor("Let Home Assistant read this Sentry USB").checked, false)
    assert.ok(h.text().includes("Both features disabled. The Community tab will be hidden"))

    await act(async () => h.switchFor("Wraps & License Plates").click())
    await h.settle()
    assert.ok(!h.text().includes("Both features disabled"))
    assert.deepEqual(h.writes.map((write) => [write.url, JSON.parse(write.body)]), [
      ["PUT /api/config/preference", { key: "community_wraps_enabled", value: "enabled" }],
    ])
    assert.equal(events, 1)
  },
))

test("Home Assistant connections show while the switch is on, with Revoke behind a yes", async () => harness(
  {}, {},
  (url) => url === "/api/home-assistant"
    ? { enabled: true, auth_required: true, connections: [{ id: "a1", name: "Home Assistant", created_at: null, last_used_at: null }] }
    : {},
  async (h) => {
    await h.render(createElement(IntegrationsArea))
    assert.equal(h.switchFor("Let Home Assistant read this Sentry USB").checked, true)
    const revoke = h.container.querySelector('button[aria-label="Revoke Home Assistant"]') as HTMLButtonElement
    assert.ok(revoke)
    await act(async () => revoke.click())
    assert.ok(h.text().includes("Revoke Home Assistant? It stops getting this Sentry USB's status until it signs in again."))
    const yes = [...h.container.querySelectorAll("button")].find((button) => button.textContent === "Yes, revoke")!
    await act(async () => yes.click())
    await h.settle()
    assert.deepEqual(h.writes.map((write) => write.url), ["DELETE /api/home-assistant/connections/a1"])
    assert.ok(h.text().includes("No Home Assistant has signed in yet."))
  },
))

test("the Network area draws its groups, and a ?travel=1 link is handled", async () => harness({ AP_SSID: "Road", AP_PASS: "12345678" }, {}, () => ({}), async (h) => {
  const { SettingsShellContext } = await import("../../../../pages/settings/shellContext.ts")
  const { default: NetworkArea } = await import("../../../../pages/settings/areas/NetworkArea.tsx")
  let handled = 0
  const shell = {
    status: null, refreshStatus: async () => {}, version: null, hostname: null, runSetup: () => {}, setupBusy: false,
    travelModeRequested: true, clearTravelModeRequest: () => { handled++ },
  }
  await h.render(createElement(SettingsShellContext.Provider, { value: shell }, createElement(NetworkArea)))
  for (const text of ["Connection", "Hotspot", "Away Mode", "Sentry Cloud", "Device hostname", "Travel Mode"]) {
    assert.ok(h.text().includes(text), text)
  }
  assert.equal(h.switchFor("WiFi access point").checked, true)
  assert.ok(handled >= 1)
}))
