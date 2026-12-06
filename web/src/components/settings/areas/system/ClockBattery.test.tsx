import assert from 'node:assert/strict'
import test from 'node:test'
import { act, createElement } from 'react'
import { Window } from 'happy-dom'

async function setup(config: Record<string, string>) {
  const win = new Window({ url: 'http://localhost/' })
  const values = { window: win, document: win.document, navigator: win.navigator, IS_REACT_ACT_ENVIRONMENT: true }
  const descriptors = Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const oldFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = String(input)
    if (url === '/api/setup/config') return Response.json(Object.fromEntries(Object.entries(config).map(([k, v]) => [k, { value: v, active: true }])))
    if (url === '/api/config/preference') return Response.json({})
    return Response.json({})
  }
  const store = await import('../../../../lib/settings/configDraft.ts')
  store.resetConfigDraftForTests()
  const { ClockBattery } = await import('./ClockBattery.tsx')
  const { createRoot } = await import('react-dom/client')
  const container = win.document.createElement('div')
  win.document.body.append(container)
  const root = createRoot(container)
  await act(async () => root.render(createElement(ClockBattery)))
  await act(async () => { await store.configDraft.load() })
  return {
    container, store,
    switchFor: (label: string) => container.querySelector(`input[aria-label="${label}"]`) as unknown as HTMLInputElement,
    draft: () => store.configDraft.getState().draft,
    async cleanup() {
      await act(async () => root.unmount())
      store.resetConfigDraftForTests()
      globalThis.fetch = oldFetch
      for (const [key, descriptor] of descriptors) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
      win.close()
    },
  }
}

test('trickle charging turns on only once the rechargeable battery box is ticked', async () => {
  const dom = await setup({ RTC_BATTERY_ENABLED: 'true' })
  try {
    assert.equal(dom.switchFor('Enable trickle charging').checked, false)
    await act(async () => dom.switchFor('Enable trickle charging').click())
    assert.match(dom.container.textContent ?? '', /Rechargeable Battery Required/)
    assert.notEqual(dom.draft().RTC_TRICKLE_CHARGE, 'true')
    const ack = dom.container.querySelector('input[type="checkbox"]:not([role="switch"])') as unknown as HTMLInputElement
    await act(async () => ack.click())
    assert.equal(dom.draft().RTC_TRICKLE_CHARGE, 'true')
    // No battery, no charging.
    await act(async () => dom.switchFor('Enable RTC Battery support').click())
    assert.equal(dom.draft().RTC_BATTERY_ENABLED, 'false')
    assert.notEqual(dom.draft().RTC_TRICKLE_CHARGE, 'true')
    assert.equal(dom.switchFor('Enable trickle charging'), null)
  } finally {
    await dom.cleanup()
  }
})

test('a saved trickle charge shows on with no acknowledgment box', async () => {
  const dom = await setup({ RTC_BATTERY_ENABLED: 'true', RTC_TRICKLE_CHARGE: 'true' })
  try {
    assert.equal(dom.switchFor('Enable trickle charging').checked, true)
    assert.doesNotMatch(dom.container.textContent ?? '', /Rechargeable Battery Required|Hardware Required/)
    await act(async () => dom.switchFor('Enable trickle charging').click())
    assert.equal(dom.draft().RTC_TRICKLE_CHARGE, 'false')
  } finally {
    await dom.cleanup()
  }
})
