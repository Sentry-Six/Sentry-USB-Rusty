import assert from "node:assert/strict"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { Window } from "happy-dom"
import { SecurityStep } from "./steps/SecurityStep.tsx"
import { ReviewStep } from "./steps/ReviewStep.tsx"
import { HOME_ASSISTANT_HINT, homeAssistantEnabled } from "./homeAssistant.ts"

function render(markup: string, run: (document: Document) => void) {
  const win = new Window()
  try {
    win.document.body.innerHTML = markup
    run(win.document as unknown as Document)
  } finally { win.close() }
}

function step(data: Record<string, string>, onChange: (key: string, value: string) => void = () => {}) {
  return renderToStaticMarkup(createElement(SecurityStep, {
    data, onChange, onBatchChange() {}, setupAlreadyFinished: true,
  }))
}

function toggle(document: Document) {
  const label = [...document.querySelectorAll("label")].find((node) => node.textContent?.includes("Let Home Assistant read this Sentry USB"))
  assert.ok(label, "the Home Assistant toggle is on the Security step")
  return label.querySelector("input")!
}

test("the setting is on unless the config says off", () => {
  for (const value of [undefined, "", "  ", "true", "TRUE", "yes", "1"]) {
    assert.equal(homeAssistantEnabled(value === undefined ? {} : { HOME_ASSISTANT_ENABLED: value }), true, String(value))
  }
  for (const value of ["false", "False", " false ", "no", "off", "0"]) {
    assert.equal(homeAssistantEnabled({ HOME_ASSISTANT_ENABLED: value }), false, value)
  }
})

test("the Security step has one Home Assistant toggle, on by default, with a plain hint", () => {
  render(step({}), (document) => {
    assert.equal(toggle(document).checked, true)
    assert.ok(document.body.textContent?.includes(HOME_ASSISTANT_HINT))
    assert.match(HOME_ASSISTANT_HINT, /can't see the car's location, and it can't control the car unless you allow it/)
    assert.doesNotMatch(document.body.textContent ?? "", /MQTT|broker|announc/i)
  })
  render(step({ HOME_ASSISTANT_ENABLED: "true" }), (document) => assert.equal(toggle(document).checked, true))
  render(step({ HOME_ASSISTANT_ENABLED: "false" }), (document) => assert.equal(toggle(document).checked, false))
})

test("switching the toggle writes true or false", async () => {
  const win = new Window({ url: "http://localhost/" })
  const globals = { window: win, document: win.document, navigator: win.navigator, IS_REACT_ACT_ENVIRONMENT: true }
  const descriptors = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const { act } = await import("react")
  const { createRoot } = await import("react-dom/client")
  const container = win.document.createElement("div")
  win.document.body.append(container)
  const root = createRoot(container as unknown as HTMLElement)
  let data: Record<string, string> = {}
  const draw = () => root.render(createElement(SecurityStep, {
    data, onBatchChange() {}, setupAlreadyFinished: true,
    onChange(key, value) { data = { ...data, [key]: value }; draw() },
  }))
  try {
    await act(async () => draw())
    assert.equal(data.HOME_ASSISTANT_ENABLED, undefined, "showing the step changes nothing")
    await act(async () => toggle(win.document as unknown as Document).click())
    assert.equal(data.HOME_ASSISTANT_ENABLED, "false")
    assert.equal(toggle(win.document as unknown as Document).checked, false)
    await act(async () => toggle(win.document as unknown as Document).click())
    assert.equal(data.HOME_ASSISTANT_ENABLED, "true")
  } finally {
    await act(async () => root.unmount())
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    win.close()
  }
})

test("Review shows the setting under Security, as Enabled when it was never set", () => {
  const review = (data: Record<string, string>) => renderToStaticMarkup(createElement(ReviewStep, {
    data, onChange() {}, onBatchChange() {}, setupAlreadyFinished: true,
  }))
  for (const [data, shown] of [
    [{}, "Enabled"],
    [{ HOME_ASSISTANT_ENABLED: "true" }, "Enabled"],
    [{ HOME_ASSISTANT_ENABLED: "false" }, "Disabled"],
  ] as const) {
    render(review(data), (document) => {
      const section = [...document.querySelectorAll("h4")].find((node) => node.textContent === "Security")
      assert.ok(section, "the Security section is listed")
      const rows = section.parentElement!.parentElement!.textContent ?? ""
      assert.match(rows, new RegExp(`HOME_ASSISTANT_ENABLED\\s*${shown}`))
    })
    assert.doesNotMatch(review(data), /MQTT/)
  }
})
