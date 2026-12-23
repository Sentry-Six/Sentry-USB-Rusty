import assert from "node:assert/strict"
import test from "node:test"
import { act, createElement } from "react"
import { Window } from "happy-dom"

type Handler = (data: unknown) => void

// A page with the export bar, a fake Pi behind fetch and a fake WebSocket.
async function page(strict = false) {
  const win = new Window({ url: "http://localhost/" })
  const descriptors = ["window", "document", "navigator", "IS_REACT_ACT_ENVIRONMENT"].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  )
  for (const [key, value] of Object.entries({ window: win, document: win.document, navigator: win.navigator, IS_REACT_ACT_ENVIRONMENT: true })) {
    Object.defineProperty(globalThis, key, { configurable: true, value })
  }
  const pi = {
    status: { running: false, routes: 0, total: 0, routesDone: false, boot: 7, rev: 1 } as Record<string, unknown>,
    fail: false,
    reads: 0,
    // When set, status reads wait for release() before answering.
    hold: null as null | { release: () => void; wait: Promise<void> },
    signals: [] as AbortSignal[],
  }
  const oldFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes("/drives/data/export-status")) {
      pi.reads += 1
      if (init?.signal) pi.signals.push(init.signal)
      if (pi.hold) await pi.hold.wait
      if (pi.fail) throw new Error("offline")
      return Response.json(pi.status)
    }
    if (u.includes("/drives/status")) return Response.json({ running: false, routes_count: 0, processed_count: 0 })
    return new Response("", { status: 404 })
  }
  const { wsClient } = await import("../../lib/ws.ts")
  const handlers = new Map<string, Handler>()
  const oldSubscribe = wsClient.subscribe.bind(wsClient)
  const oldOnStatus = wsClient.onStatusChange.bind(wsClient)
  wsClient.subscribe = (type: string, handler: Handler) => {
    handlers.set(type, handler)
    return () => handlers.delete(type)
  }
  let reconnect: (connected: boolean) => void = () => {}
  wsClient.onStatusChange = (cb: (connected: boolean) => void) => {
    reconnect = cb
    return () => {}
  }
  // The link's own navigation is the browser's business, not the test's.
  win.document.addEventListener("click", (e) => e.preventDefault())

  const store = await import("../../lib/exportStore.ts")
  store.resetExportState()
  const frames: string[] = []
  const { DrivesActionsBar } = await import("./DrivesActionsBar.tsx")
  const { createRoot } = await import("react-dom/client")
  const container = win.document.createElement("div")
  win.document.body.append(container)
  const root = createRoot(container)
  const settle = (ms = 20) => act(async () => { await new Promise((r) => win.setTimeout(r, ms)) })
  const { StrictMode } = await import("react")
  const bar = createElement(DrivesActionsBar, { onChanged: () => {} })
  await act(async () => root.render(strict ? createElement(StrictMode, null, bar) : bar))
  await settle()
  // Record where the click sends the download frame instead of loading it.
  const frame = win.document.querySelector<HTMLIFrameElement>("iframe")!
  Object.defineProperty(frame, "contentWindow", {
    configurable: true,
    value: { location: { replace: (url: string) => frames.push(url), href: "about:blank" } },
  })

  const link = () => container.querySelector<HTMLAnchorElement>('a[href*="/api/drives/data/download"]')
  const ws = (data: Record<string, unknown>) => handlers.get("drive_export")!(data)
  return {
    win,
    pi,
    root,
    frames,
    store,
    reconnect: () => act(async () => reconnect(true)),
    container,
    settle,
    link,
    exporting: () => link() === null,
    text: () => container.textContent ?? "",
    /** Clicks Export and returns the attempt id; `then` runs in the same task, before any re-render. */
    async click(then?: (id: string) => void) {
      const a = link()!
      const id = new URL(a.href, "http://localhost").searchParams.get("attempt")!
      await act(async () => {
        a.click()
        then?.(id)
      })
      await settle()
      return id
    },
    async ws(data: Record<string, unknown>) {
      await act(async () => ws(data))
      await settle()
    },
    wsNow: ws,
    async close() {
      await act(async () => root.unmount())
      wsClient.subscribe = oldSubscribe
      wsClient.onStatusChange = oldOnStatus
      globalThis.fetch = oldFetch
      for (const [key, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else Reflect.deleteProperty(globalThis, key)
      }
      store.resetExportState()
      win.close()
    },
  }
}

const routes = (n: number) => n.toLocaleString()

test("the download opens in a hidden frame on the page body, which outlives the Drives page", async () => {
  const p = await page()
  try {
    const a = p.link()!
    assert.equal(a.hasAttribute("download"), false, "an error body is never saved as the backup")
    const frame = p.win.document.querySelector<HTMLIFrameElement>(`iframe[name="${a.getAttribute("target")}"]`)!
    assert.ok(frame)
    assert.equal(frame.hidden, true)
    assert.equal(frame.parentElement, p.win.document.body)
    await act(async () => p.root.render(createElement("div")))
    assert.ok(frame.isConnected, "leaving the page keeps the download going")
  } finally {
    await p.close()
  }
})

test("a refusal that arrives before the click re-renders still shows, with no bar", async () => {
  const p = await page()
  try {
    await p.click((id) => p.wsNow({ phase: "refused", attempt: id, boot: 7, rev: 2, running: false }))
    assert.equal(p.exporting(), false)
    assert.match(p.text(), /still being built or downloaded/)
  } finally {
    await p.close()
  }
})

test("a refused click drops its bar at once, even when status reads fail", async () => {
  const p = await page()
  try {
    const id = await p.click()
    assert.ok(p.exporting(), "the click shows a bar")
    p.pi.fail = true
    await p.ws({ phase: "refused", attempt: id, boot: 7, rev: 2, running: false })
    assert.equal(p.exporting(), false, "Export is back")
    assert.match(p.text(), /still being built or downloaded/)
  } finally {
    await p.close()
  }
})

test("a refusal while another build runs shows that build", async () => {
  const p = await page()
  try {
    const id = await p.click()
    p.pi.fail = true
    await p.ws({ phase: "refused", attempt: id, boot: 7, rev: 2, running: true, routes: 400, total: 1000 })
    assert.ok(p.exporting())
    assert.ok(p.text().includes(`${routes(400)} of ${routes(1000)} routes`))
  } finally {
    await p.close()
  }
})

test("the frame's error body is shown for this click", async () => {
  const p = await page()
  try {
    const id = await p.click()
    const { reportExportFrameLoad } = await import("../../lib/exportFrame.ts")
    // What a 503 looks like when it loads in the frame; the blank first load and other pages are ignored.
    await act(async () => {
      reportExportFrameLoad("about:blank", "")
      reportExportFrameLoad(`http://localhost/login?attempt=${id}`, "Please sign in")
      reportExportFrameLoad("http://localhost/api/drives/data/download?attempt=old", '{"error":"x"}')
      reportExportFrameLoad(`http://localhost/api/drives/data/download?attempt=${id}`, '{"error":"Sentry USB is stopping."}')
    })
    await p.settle()
    assert.match(p.text(), /Sentry USB is stopping\./)
    assert.equal(p.exporting(), false)
  } finally {
    await p.close()
  }
})

test("status reads never overlap and a read asked for meanwhile still runs", async () => {
  const p = await page()
  try {
    let release = () => {}
    p.pi.hold = { release: () => release(), wait: new Promise<void>((r) => (release = r)) }
    const before = p.pi.reads
    // The first read hangs; a refusal of this click and an event from an
    // unknown boot each ask for another.
    const id = await p.click()
    await p.ws({ phase: "refused", attempt: id, boot: 7, rev: 2 })
    await p.ws({ phase: "progress", boot: 99, rev: 1 })
    assert.equal(p.pi.reads, before + 1, "one read in flight")
    p.pi.hold = null
    await act(async () => release())
    await p.settle(50)
    assert.equal(p.pi.reads, before + 2, "the asked-for read ran after it")
  } finally {
    await p.close()
  }
})

test("this click's failure survives another client's build and its error", async () => {
  const p = await page()
  try {
    const id = await p.click()
    await p.ws({ phase: "error", attempt: id, error: "disk full", boot: 7, rev: 3 })
    await p.ws({ phase: "starting", attempt: "someone-else", boot: 7, rev: 4 })
    await p.ws({ phase: "error", attempt: "someone-else", error: "other failure", boot: 7, rev: 5 })
    assert.match(p.text(), /Export failed: disk full/)
    assert.doesNotMatch(p.text(), /other failure/)
  } finally {
    await p.close()
  }
})

test("a newer idle reply right after a click keeps the click's bar", async () => {
  const p = await page()
  try {
    await p.click()
    // The next poll: a newer revision, still idle; the Pi has not seen the click yet.
    p.pi.status = { ...p.pi.status, rev: 9 }
    const reads = p.pi.reads
    await p.settle(5200)
    assert.ok(p.pi.reads > reads, "the poll ran")
    assert.ok(p.exporting(), "the bar waits for the Pi")
  } finally {
    await p.close()
  }
})

test("a click the Pi never confirms says so after the grace period", async () => {
  const p = await page()
  try {
    await p.click()
    await p.settle(8200)
    assert.equal(p.exporting(), false)
    assert.match(p.text(), /did not confirm the export/)
  } finally {
    await p.close()
  }
})

test("the click loads the download in the frame, replacing its history entry", async () => {
  const p = await page()
  try {
    const id = await p.click()
    assert.equal(p.frames.length, 1)
    assert.match(p.frames[0], new RegExp(`/api/drives/data/download\\?attempt=${id}$`))
  } finally {
    await p.close()
  }
})

test("a second activation before the page updates starts nothing", async () => {
  const p = await page()
  try {
    const a = p.link()!
    await act(async () => {
      a.click()
      a.click()
    })
    await p.settle()
    assert.equal(p.frames.length, 1, "one download request")
  } finally {
    await p.close()
  }
})

test("leaving Drives keeps the click: its result is shown on return", async () => {
  const p = await page()
  try {
    const id = await p.click()
    const { DrivesActionsBar } = await import("./DrivesActionsBar.tsx")
    await act(async () => p.root.render(createElement("div")))
    const { reportExportFrameLoad } = await import("../../lib/exportFrame.ts")
    // The refusal arrives in the frame while the page is elsewhere.
    reportExportFrameLoad(`http://localhost/api/drives/data/download?attempt=${id}`, '{"error":"busy","phase":"refused"}')
    await act(async () => p.root.render(createElement(DrivesActionsBar, { onChanged: () => {} })))
    await p.settle()
    assert.match(p.text(), /still being built or downloaded/)
    assert.equal(p.exporting(), false)
  } finally {
    await p.close()
  }
})

test("leaving the page aborts a status read in flight; a reconnect reads again", async () => {
  const p = await page()
  try {
    const before = p.pi.reads
    await p.reconnect()
    await p.settle()
    assert.equal(p.pi.reads, before + 1, "the WebSocket came back: read the status")
    let release = () => {}
    p.pi.hold = { release: () => release(), wait: new Promise<void>((r) => (release = r)) }
    await p.reconnect()
    const held = p.pi.signals[p.pi.signals.length - 1]
    await act(async () => p.root.render(createElement("div")))
    assert.equal(held.aborted, true)
    release()
  } finally {
    await p.close()
  }
})

test("under StrictMode the page makes one frame and the bar still works", async () => {
  const p = await page(true)
  try {
    assert.equal(p.win.document.querySelectorAll("iframe").length, 1)
    const id = await p.click()
    await p.ws({ phase: "starting", attempt: id, boot: 7, rev: 2 })
    await p.ws({ phase: "progress", attempt: id, boot: 7, rev: 3, routes: 5, total: 10 })
    assert.ok(p.text().includes(`${routes(5)} of ${routes(10)} routes`))
  } finally {
    await p.close()
  }
})
