import assert from "node:assert/strict"
import test from "node:test"
import { act, createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { Window } from "happy-dom"
import { ArchiveStep } from "./steps/ArchiveStep.tsx"
import { ReviewStep } from "./steps/ReviewStep.tsx"

test("Unraid compatibility is opt-in and only shown for SMB", () => {
  const win = new Window()
  try {
    for (const system of ["cifs", "nfs", "rsync", "rclone", "none"]) {
      for (const value of [undefined, "false", "true", "yes"]) {
        const data: Record<string, string> = { ARCHIVE_SYSTEM: system }
        if (value !== undefined) data.CIFS_NOSERVERINO = value
        win.document.body.innerHTML = renderToStaticMarkup(createElement(ArchiveStep, {
          data, onChange() {}, onBatchChange() {},
        }))
        const label = [...win.document.querySelectorAll("label")].find(node => node.textContent.includes("Unraid SMB compatibility"))
        if (system === "cifs") {
          assert.ok(label)
          assert.equal(label.querySelector("input")!.checked, value === "true" || value === "yes")
        } else {
          assert.equal(label, undefined)
        }
      }
    }
  } finally { win.close() }
})

test("toggling compatibility sends the setting to Test Connection and supports disabling it", async () => {
  const win = new Window({ url: "http://localhost/" })
  const globals = { window: win, document: win.document, navigator: win.navigator, IS_REACT_ACT_ENVIRONMENT: true }
  const descriptors = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const oldFetch = globalThis.fetch
  const { createRoot } = await import("react-dom/client")
  const container = win.document.createElement("div")
  win.document.body.append(container)
  const root = createRoot(container)
  const requests: Record<string, string>[] = []
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "/api/setup/test-archive")
    requests.push(JSON.parse(options!.body as string))
    return Response.json({ success: true })
  }
  let data: Record<string, string> = {
    ARCHIVE_SYSTEM: "cifs", ARCHIVE_SERVER: "nas.local", SHARE_NAME: "TeslaCam",
    SHARE_USER: "test", SHARE_PASSWORD: "test",
  }
  const render = () => root.render(createElement(ArchiveStep, {
    data, onBatchChange() {}, onChange(key, value) { data = { ...data, [key]: value }; render() },
  }))
  const checkbox = () => [...container.querySelectorAll("label")]
    .find(node => node.textContent.includes("Unraid SMB compatibility"))!.querySelector("input")!
  const testButton = () => [...container.querySelectorAll("button")].find(node => node.textContent.trim() === "Test Connection")!
  try {
    await act(async () => render())
    assert.equal(data.CIFS_NOSERVERINO, undefined, "rendering does not opt existing users in")
    await act(async () => checkbox().click())
    assert.equal(data.CIFS_NOSERVERINO, "true")
    await act(async () => testButton().click())
    assert.equal(requests[0].CIFS_NOSERVERINO, "true")
    assert.match(container.textContent, /Connection successful/)
    await act(async () => checkbox().click())
    assert.equal(data.CIFS_NOSERVERINO, "false")
    assert.doesNotMatch(container.textContent, /Connection successful/, "changing mount options invalidates the old test result")
    await act(async () => testButton().click())
    assert.equal(requests[1].CIFS_NOSERVERINO, "false")
    assert.equal(requests[1].SHARE_NAME, "TeslaCam")
    assert.match(renderToStaticMarkup(createElement(ReviewStep, {
      data: { ...data, CIFS_NOSERVERINO: "true" }, onChange() {}, onBatchChange() {},
    })), /CIFS_NOSERVERINO.*Enabled/)
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = oldFetch
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    win.close()
  }
})

test("driving-only belongs to Recent Clips, before Track Mode, and remains opt-in", () => {
  const win = new Window()
  try {
    for (const system of ["cifs", "nfs", "rsync", "rclone", "none"]) {
      for (const recent of ["true", "false"]) {
        for (const driving of [undefined, "true", "false"]) {
          const data: Record<string, string> = { ARCHIVE_SYSTEM: system, ARCHIVE_RECENTCLIPS: recent }
          if (driving !== undefined) data.ARCHIVE_RECENTCLIPS_DRIVING_ONLY = driving
          win.document.body.innerHTML = renderToStaticMarkup(createElement(ArchiveStep, { data, onChange() {}, onBatchChange() {} }))
          const labels = [...win.document.querySelectorAll("label")]
          const driveLabel = labels.find(node => node.textContent.trim() === "Only Recent Clips from driving")
          if (system === "none" || recent === "false") { assert.equal(driveLabel, undefined); continue }
          assert.ok(driveLabel)
          const recentLabel = labels.find(node => node.textContent.trim() === "Recent Clips")!
          const trackLabel = labels.find(node => node.textContent.trim() === "Track Mode Clips")!
          assert.ok(recentLabel.parentElement!.contains(driveLabel), "the child control belongs to Recent Clips")
          assert.ok(!trackLabel.parentElement!.contains(driveLabel), "it must not appear under Track Mode")
          assert.ok(labels.indexOf(recentLabel) < labels.indexOf(driveLabel))
          assert.ok(labels.indexOf(driveLabel) < labels.indexOf(trackLabel))
          assert.equal(driveLabel.querySelector("input")!.checked, driving === "true")
        }
      }
    }
  } finally { win.close() }
})

test("Find shares is offered for NFS only and waits for a server address", () => {
  const win = new Window()
  try {
    for (const system of ["cifs", "nfs", "rsync", "rclone", "none"]) {
      for (const server of [undefined, "   ", "192.168.1.10"]) {
        const data: Record<string, string> = { ARCHIVE_SYSTEM: system }
        if (server !== undefined) data.ARCHIVE_SERVER = server
        win.document.body.innerHTML = renderToStaticMarkup(createElement(ArchiveStep, {
          data, onChange() {}, onBatchChange() {},
        }))
        const button = [...win.document.querySelectorAll("button")].find(node => node.textContent.trim() === "Find shares")
        if (system !== "nfs") { assert.equal(button, undefined); continue }
        assert.ok(button)
        assert.equal(button.disabled, server !== "192.168.1.10")
      }
    }
  } finally { win.close() }
})

test("Find shares lists what the NAS shares, fills the path on click, and explains failures", async () => {
  const win = new Window({ url: "http://localhost/" })
  const globals = { window: win, document: win.document, navigator: win.navigator, IS_REACT_ACT_ENVIRONMENT: true }
  const descriptors = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const oldFetch = globalThis.fetch
  const { createRoot } = await import("react-dom/client")
  const container = win.document.createElement("div")
  win.document.body.append(container)
  const root = createRoot(container)
  const requests: Record<string, string>[] = []
  let reply: () => Response = () => Response.json({})
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "/api/setup/find-shares")
    assert.equal(options!.method, "POST")
    requests.push(JSON.parse(options!.body as string))
    return reply()
  }
  let data: Record<string, string> = {
    ARCHIVE_SYSTEM: "nfs", ARCHIVE_SERVER: " 192.168.1.10 ", SHARE_NAME: "/volume/old/.data",
    SHARE_PASSWORD: "left over from an SMB attempt",
  }
  const render = () => root.render(createElement(ArchiveStep, {
    data, onBatchChange() {}, onChange(key, value) { data = { ...data, [key]: value }; render() },
  }))
  const findButton = () => [...container.querySelectorAll("button")].find(node => node.textContent.trim() === "Find shares")!
  const shareButtons = () => [...container.querySelectorAll("li button")]
  const pathInput = () => container.querySelector<HTMLInputElement>('input[placeholder="/volume1/TeslaCam"]')!
  try {
    await act(async () => render())
    assert.equal(shareButtons().length, 0)

    reply = () => Response.json({
      shares: [
        { path: "/var/nfs/shared/USB", clients: "192.168.1.39", allowed: true },
        { path: "/var/nfs/named", clients: "garage-pi.local", allowed: null },
        { path: "/var/nfs/private", clients: "192.168.1.50", allowed: false },
      ],
      pi_address: "192.168.1.39",
    })
    await act(async () => findButton().click())
    assert.deepEqual(requests[0], { ARCHIVE_SYSTEM: "nfs", ARCHIVE_SERVER: "192.168.1.10", NFS_VERSION: "3" },
      "only the server address and NFS version are sent")
    assert.equal(data.NFS_VERSION, undefined, "finding shares does not write the version setting")
    assert.deepEqual(shareButtons().map(node => node.textContent), [
      "/var/nfs/shared/USB",
      "/var/nfs/namedShared with garage-pi.local",
      "/var/nfs/privateNot shared with this Pi",
    ])
    assert.doesNotMatch(container.textContent, /isn't sharing anything/)
    assert.equal(data.SHARE_NAME, "/volume/old/.data", "finding shares alone leaves the typed path")

    await act(async () => (shareButtons()[0] as HTMLButtonElement).click())
    assert.equal(data.SHARE_NAME, "/var/nfs/shared/USB")
    assert.equal(pathInput().value, "/var/nfs/shared/USB")
    assert.ok(!pathInput().disabled && !pathInput().readOnly, "the path can still be typed by hand")

    reply = () => Response.json({
      shares: [{ path: "/var/nfs/private", clients: "192.168.1.50", allowed: false }],
      pi_address: "192.168.1.39",
    })
    await act(async () => findButton().click())
    assert.match(container.textContent,
      /Your NAS isn't sharing anything with this Pi\. Add this address to its NFS allowed list: 192\.168\.1\.39/)
    assert.equal(shareButtons().length, 1, "shares this Pi can't use are still listed")

    reply = () => Response.json({
      error: "Couldn't reach the NFS service on 192.168.1.10. Check the address and make sure NFS is turned on in your NAS settings.",
      reason: "unreachable", pi_address: "192.168.1.39",
    }, { status: 502 })
    await act(async () => findButton().click())
    assert.match(container.textContent, /Couldn't reach the NFS service on 192\.168\.1\.10/)
    assert.doesNotMatch(container.textContent, /isn't sharing anything/)
    assert.equal(shareButtons().length, 0)

    reply = () => new Response("<html>502</html>", { status: 502 })
    await act(async () => findButton().click())
    assert.match(container.textContent, /Unable to connect to device/)

    reply = () => Response.json({
      shares: [{ path: "/var/nfs/shared/USB", clients: "*", allowed: true }], pi_address: "192.168.1.39",
    })
    await act(async () => findButton().click())
    assert.equal(shareButtons().length, 1)
    data = { ...data, ARCHIVE_SERVER: "192.168.1.11" }
    await act(async () => render())
    assert.equal(shareButtons().length, 0, "a list from one NAS is not shown for another address")
    assert.equal(requests.length, 5)
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = oldFetch
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    win.close()
  }
})

test("NFS version is an NFS-only choice that defaults to 3 and is shown in Review", () => {
  const win = new Window()
  try {
    const versionButtons = () => [...win.document.querySelectorAll('[aria-label="NFS Version"] button')]
    for (const system of ["cifs", "nfs", "rsync", "rclone", "none"]) {
      for (const version of [undefined, "", "3", "4.1"]) {
        const data: Record<string, string> = { ARCHIVE_SYSTEM: system }
        if (version !== undefined) data.NFS_VERSION = version
        win.document.body.innerHTML = renderToStaticMarkup(createElement(ArchiveStep, {
          data, onChange() {}, onBatchChange() {},
        }))
        if (system !== "nfs") { assert.equal(versionButtons().length, 0); continue }
        assert.deepEqual(versionButtons().map(node => node.textContent), ["3", "4.1"])
        assert.deepEqual(versionButtons().map(node => node.getAttribute("aria-pressed")),
          version === "4.1" ? ["false", "true"] : ["true", "false"])
        assert.match(win.document.body.textContent,
          /Use 4\.1 only if your NAS requires it\. The share path is usually different for 4\.1\./)
      }
    }
    const review = (data: Record<string, string>) => {
      win.document.body.innerHTML = renderToStaticMarkup(createElement(ReviewStep, { data, onChange() {}, onBatchChange() {} }))
      const row = [...win.document.querySelectorAll("div")].find(node => node.children.length === 2 && node.children[0].textContent === "NFS_VERSION")
      return row?.children[1].textContent
    }
    const nfs = { ARCHIVE_SYSTEM: "nfs", ARCHIVE_SERVER: "nas.local", SHARE_NAME: "/USB" }
    assert.equal(review(nfs), "3", "an NFS archive that never set the version reviews as 3")
    assert.equal(review({ ...nfs, NFS_VERSION: "3" }), "3")
    assert.equal(review({ ...nfs, NFS_VERSION: "4.1" }), "4.1")
    assert.equal(review({ ...nfs, ARCHIVE_SYSTEM: "cifs", NFS_VERSION: "4.1" }), undefined,
      "a leftover version is not shown for another archive system")
  } finally { win.close() }
})

test("choosing NFS 4.1 clears old results and is sent to Find shares and Test Connection", async () => {
  const win = new Window({ url: "http://localhost/" })
  const globals = { window: win, document: win.document, navigator: win.navigator, IS_REACT_ACT_ENVIRONMENT: true }
  const descriptors = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const oldFetch = globalThis.fetch
  const { createRoot } = await import("react-dom/client")
  const container = win.document.createElement("div")
  win.document.body.append(container)
  const root = createRoot(container)
  const requests: { url: string; body: Record<string, string> }[] = []
  let findReply: () => Response = () => Response.json({})
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), body: JSON.parse(options!.body as string) })
    return url === "/api/setup/find-shares" ? findReply() : Response.json({ success: true })
  }
  let data: Record<string, string> = {
    ARCHIVE_SYSTEM: "nfs", ARCHIVE_SERVER: "192.168.1.143", SHARE_NAME: "/var/nfs/shared/USB",
  }
  const render = () => root.render(createElement(ArchiveStep, {
    data, onBatchChange() {}, onChange(key, value) { data = { ...data, [key]: value }; render() },
  }))
  const button = (label: string) => [...container.querySelectorAll("button")].find(node => node.textContent.trim() === label)!
  const shareButtons = () => [...container.querySelectorAll("li button")]
  try {
    await act(async () => render())
    assert.equal(data.NFS_VERSION, undefined, "rendering does not write the version for existing users")

    findReply = () => Response.json({
      shares: [{ path: "/var/nfs/shared/USB", clients: "192.168.1.39", allowed: true }],
      pi_address: "192.168.1.39", version: "3",
    })
    await act(async () => button("Find shares").click())
    await act(async () => button("Test Connection").click())
    assert.equal(shareButtons().length, 1)
    assert.match(container.textContent, /Connection successful/)
    assert.equal(requests[1].body.NFS_VERSION, undefined, "an untouched version is tested as the default")

    await act(async () => button("4.1").click())
    assert.equal(data.NFS_VERSION, "4.1")
    assert.equal(shareButtons().length, 0, "version 3 results are cleared: the paths differ for 4.1")
    assert.doesNotMatch(container.textContent, /Connection successful/, "the old test result is for another version")

    findReply = () => Response.json({
      shares: [
        { path: "/Media", clients: "", allowed: null },
        { path: "/USB", clients: "", allowed: null },
      ],
      pi_address: "192.168.1.39", version: "4.1",
    })
    await act(async () => button("Find shares").click())
    assert.deepEqual(requests[2], {
      url: "/api/setup/find-shares",
      body: { ARCHIVE_SYSTEM: "nfs", ARCHIVE_SERVER: "192.168.1.143", NFS_VERSION: "4.1" },
    })
    assert.deepEqual(shareButtons().map(node => node.textContent), ["/Media", "/USB"],
      "version 4.1 shares carry no allowed or not-shared label")
    assert.doesNotMatch(container.textContent, /isn't sharing anything|Not shared with this Pi|Shared with/)
    await act(async () => (shareButtons()[1] as HTMLButtonElement).click())
    assert.equal(data.SHARE_NAME, "/USB")
    await act(async () => button("Test Connection").click())
    assert.equal(requests[3].url, "/api/setup/test-archive")
    assert.equal(requests[3].body.NFS_VERSION, "4.1")
    assert.equal(requests[3].body.SHARE_NAME, "/USB")

    findReply = () => Response.json({
      error: "Your NAS didn't accept NFS version 4.1. Turn on 4.1 in your NAS settings, or choose version 3.",
      reason: "version_unsupported", pi_address: "192.168.1.39",
    }, { status: 502 })
    await act(async () => button("Find shares").click())
    assert.match(container.textContent, /Your NAS didn't accept NFS version 4\.1\. Turn on 4\.1 in your NAS settings, or choose version 3\./)
    assert.equal(shareButtons().length, 0)

    await act(async () => button("3").click())
    assert.equal(data.NFS_VERSION, "3", "going back to 3 is saved explicitly")
    assert.doesNotMatch(container.textContent, /didn't accept NFS version 4\.1/, "the 4.1 failure is cleared with the version")
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = oldFetch
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    win.close()
  }
})
