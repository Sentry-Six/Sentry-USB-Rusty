import assert from "node:assert/strict"
import test from "node:test"
import { act, createElement } from "react"
import { Window } from "happy-dom"
import { HomeAssistantSection } from "./HomeAssistantSection.tsx"
import { connectionTime } from "./homeAssistantConnections.ts"

type Call = { url: string; method: string }

async function environment(
  respond: (call: Call) => Response | Promise<Response>,
  run: (page: { container: HTMLElement; calls: Call[]; text: () => string; click: (label: string) => Promise<void> }) => Promise<void>,
) {
  const browser = new Window({ url: "http://localhost/" })
  const globals = { window: browser, document: browser.document, navigator: browser.navigator, IS_REACT_ACT_ENVIRONMENT: true }
  const descriptors = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const originalFetch = globalThis.fetch
  const calls: Call[] = []
  globalThis.fetch = async (url, init) => {
    const call = { url: String(url), method: init?.method ?? "GET" }
    calls.push(call)
    return respond(call)
  }
  const { createRoot } = await import("react-dom/client")
  const container = browser.document.createElement("div") as unknown as HTMLElement
  browser.document.body.append(container as never)
  const root = createRoot(container)
  const button = (label: string) => {
    const found = [...container.querySelectorAll("button")].find(
      (element) => element.textContent?.trim() === label || element.getAttribute("aria-label") === label,
    )
    assert.ok(found, `missing ${label} button in: ${container.textContent}`)
    return found
  }
  try {
    await act(async () => root.render(createElement(HomeAssistantSection)))
    await run({
      container,
      calls,
      text: () => container.textContent ?? "",
      click: async (label) => { await act(async () => button(label).click()) },
    })
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = originalFetch
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    browser.close()
  }
}

const kitchen = { id: "a1b2c3", name: "Home Assistant", created_at: "2026-12-01T09:30:00Z", last_used_at: "2026-12-05T18:45:00Z" }
const spare = { id: "d4e5f6", name: "Spare tablet", created_at: "2026-12-04T12:00:00Z", last_used_at: null }

test("with a web login the card says Home Assistant signs in and lists the connections", async () => {
  await environment(
    () => Response.json({ enabled: true, auth_required: true, connections: [kitchen, spare] }),
    async ({ calls, text, container }) => {
      assert.deepEqual(calls, [{ url: "/api/home-assistant", method: "GET" }])
      assert.match(text(), /Home Assistant signs in with this Sentry USB's web username and password/)
      assert.match(text(), /Spare tablet/)
      assert.ok(text().includes(`Signed in ${connectionTime(kitchen.created_at)}`))
      assert.ok(text().includes(`Last used ${connectionTime(kitchen.last_used_at)}`))
      assert.match(text(), /Not used yet/)
      // Sign-in happens in Home Assistant: nothing here makes or shows a key.
      assert.equal(container.querySelectorAll("input").length, 0)
      assert.doesNotMatch(text(), /susb_|access key|Create|Copy|announc/i)
    },
  )
})

test("without a web login the card says no sign-in is needed", async () => {
  await environment(
    () => Response.json({ enabled: true, auth_required: false, connections: [] }),
    async ({ text, container }) => {
      assert.match(text(), /has no web login, so Home Assistant reads its status without signing in/)
      assert.doesNotMatch(text(), /No Home Assistant has signed in yet|Connections/)
      assert.equal(container.querySelectorAll("button").length, 0)
    },
  )
})

test("with a web login and no sign-in yet the card says so", async () => {
  await environment(
    () => Response.json({ enabled: true, auth_required: true, connections: [] }),
    async ({ text }) => assert.match(text(), /No Home Assistant has signed in yet\./),
  )
})

test("the card is not shown while the integration is turned off", async () => {
  await environment(
    () => Response.json({ enabled: false, auth_required: true, connections: [kitchen] }),
    async ({ text, container }) => {
      assert.equal(text(), "")
      assert.equal(container.children.length, 0)
    },
  )
})

test("revoking asks first, then removes the connection", async () => {
  await environment(
    ({ method }) => (method === "DELETE" ? Response.json({ success: true }) : Response.json({ enabled: true, auth_required: true, connections: [kitchen, spare] })),
    async ({ calls, text, click }) => {
      await click("Revoke Spare tablet")
      assert.match(text(), /Revoke Spare tablet\? It stops getting this Sentry USB's status until it signs in again\./)
      assert.equal(calls.length, 1, "nothing is revoked before the confirmation")
      await click("Cancel")
      assert.doesNotMatch(text(), /Yes, revoke/)
      assert.equal(calls.length, 1)

      await click("Revoke Spare tablet")
      await click("Yes, revoke")
      assert.deepEqual(calls[1], { url: "/api/home-assistant/connections/d4e5f6", method: "DELETE" })
      assert.doesNotMatch(text(), /Spare tablet/)
      assert.match(text(), /Home Assistant/)
    },
  )
})

test("a revoke that fails keeps the connection and says so", async () => {
  await environment(
    ({ method }) => (method === "DELETE" ? Response.json({ error: "no" }, { status: 500 }) : Response.json({ enabled: true, auth_required: true, connections: [spare] })),
    async ({ text, click }) => {
      await click("Revoke Spare tablet")
      await click("Yes, revoke")
      assert.match(text(), /Could not revoke Spare tablet\. Try again\./)
      assert.match(text(), /Not used yet/)
    },
  )
})

test("a connection that is already gone counts as revoked", async () => {
  await environment(
    ({ method }) => (method === "DELETE" ? Response.json({ error: "gone" }, { status: 404 }) : Response.json({ enabled: true, auth_required: true, connections: [spare] })),
    async ({ text, click }) => {
      await click("Revoke Spare tablet")
      await click("Yes, revoke")
      assert.doesNotMatch(text(), /Spare tablet|Could not revoke/)
      assert.match(text(), /No Home Assistant has signed in yet/)
    },
  )
})

test("a failed load shows an error with a retry", async () => {
  let fail = true
  await environment(
    () => (fail ? new Response("<html/>", { status: 502 }) : Response.json({ enabled: true, auth_required: false, connections: [] })),
    async ({ text, click }) => {
      assert.match(text(), /Could not load the Home Assistant connections\./)
      fail = false
      await click("Retry")
      assert.match(text(), /without signing in/)
      assert.doesNotMatch(text(), /Could not load/)
    },
  )
})

test("an answer of the wrong shape is a failed load", async () => {
  await environment(
    () => Response.json({ success: true }),
    async ({ text }) => assert.match(text(), /Could not load the Home Assistant connections\./),
  )
})
