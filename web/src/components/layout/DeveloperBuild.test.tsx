import assert from "node:assert/strict"
import test from "node:test"
import { act, createElement, Fragment } from "react"
import { Window } from "happy-dom"
import { readBuildInfo, resetBuildInfoForTests, watermarkText } from "../../hooks/useBuildInfo.ts"
import { DeveloperWatermark, VersionLabel } from "./DeveloperBuild.tsx"

async function render(reply: unknown) {
  const win = new Window({ url: "http://localhost/" })
  const values = { window: win, document: win.document, navigator: win.navigator, IS_REACT_ACT_ENVIRONMENT: true }
  const descriptors = Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const oldFetch = globalThis.fetch
  globalThis.fetch = async () => Response.json(reply)
  resetBuildInfoForTests()
  const { createRoot } = await import("react-dom/client")
  const container = win.document.createElement("div")
  win.document.body.append(container)
  const root = createRoot(container)
  await act(async () => root.render(createElement(Fragment, {}, createElement(VersionLabel), createElement(DeveloperWatermark))))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
  const mark = container.querySelector<HTMLElement>("[data-developer-watermark]")
  const result = {
    label: container.querySelector("p"),
    mark: mark && { pointerEvents: mark.style.pointerEvents, hidden: mark.getAttribute("aria-hidden"), first: mark.querySelector("span")?.textContent, count: mark.querySelectorAll("span").length },
  }
  const labelClass = result.label?.className ?? ""
  const labelText = result.label?.textContent ?? null
  await act(async () => root.unmount())
  globalThis.fetch = oldFetch
  resetBuildInfoForTests()
  for (const [key, descriptor] of descriptors) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
  win.close()
  return { labelClass, labelText, mark: result.mark }
}

test("a developer build is watermarked on every page and its version shows in amber", async () => {
  const page = await render({ version: "2026.49.5d", developer_build: true, device_mark: "3878" })
  assert.equal(page.labelText, "2026.49.5d")
  assert.match(page.labelClass, /text-amber-300/)
  assert.ok(page.mark, "the watermark is drawn")
  assert.equal(page.mark.pointerEvents, "none", "it takes no clicks")
  assert.equal(page.mark.hidden, "true")
  assert.equal(page.mark.first, "DEVELOPER BUILD · NOT FINAL · 2026.49.5d · 3878")
  assert.ok(page.mark.count > 50, "it repeats across the page")
})

test("a release has no watermark and a plain version", async () => {
  const page = await render({ version: "2026.49.4", developer_build: false, device_mark: null })
  assert.equal(page.labelText, "2026.49.4")
  assert.doesNotMatch(page.labelClass, /amber/)
  assert.equal(page.mark, null)
})

test("the reply is read defensively", () => {
  assert.deepEqual(readBuildInfo({ version: "2026.49.5d" }), { version: "2026.49.5d", developerBuild: true, deviceMark: null },
    "an older Pi without the field: the version's d decides")
  assert.deepEqual(readBuildInfo({ version: "2026.49.5", developer_build: false, device_mark: "3878" }),
    { version: "2026.49.5", developerBuild: false, deviceMark: null })
  assert.deepEqual(readBuildInfo(null), { version: null, developerBuild: false, deviceMark: null })
  assert.equal(watermarkText("2026.49.5d", null), "DEVELOPER BUILD · NOT FINAL · 2026.49.5d")
})
