import assert from 'node:assert/strict'
import test from 'node:test'
import { act, createElement, StrictMode } from 'react'
import { Window } from 'happy-dom'
import { resetConfigDraftForTests } from '../../../../lib/settings/configDraft.ts'

// Carried over from the old Software Updates card's test.
test('update installation starts only on explicit action and a failed preflight closes progress while keeping the error visible', async () => {
  const win = new Window({ url: 'http://localhost/settings?area=updates' })
  class TestSocket { static OPEN = 1; readyState = 1; close() {}; send() {}; addEventListener() {}; removeEventListener() {} }
  const values = { window: win, document: win.document, navigator: win.navigator, localStorage: win.localStorage, WebSocket: TestSocket, IS_REACT_ACT_ENVIRONMENT: true }
  const descriptors = Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const oldFetch = globalThis.fetch
  const reads: { signal: AbortSignal; resolve: (response: Response) => void }[] = []
  let resolveInternet: (response: Response) => void = () => {}
  const writes: string[] = []
  globalThis.fetch = (input, init) => {
    const url = String(input)
    if (init?.method && init.method !== 'GET') writes.push(url)
    if (url === '/api/system/update-status') return new Promise(resolve => reads.push({ signal: init?.signal as AbortSignal, resolve }))
    if (url === '/api/system/check-internet') return new Promise(resolve => { resolveInternet = resolve })
    if (url === '/api/system/version') return Promise.resolve(Response.json({ version: 'v3.22.7', boot_id: 'boot-before-update' }))
    return Promise.resolve(Response.json({}))
  }
  resetConfigDraftForTests()
  const { createRoot } = await import('react-dom/client')
  const { default: UpdatesArea } = await import('../../../../pages/settings/areas/UpdatesArea.tsx')
  const container = win.document.createElement('div')
  win.document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(createElement(StrictMode, {}, createElement(UpdatesArea))))
    assert.equal(reads.length, 2)
    assert.equal(reads[0].signal.aborted, true)
    await act(async () => reads[1].resolve(Response.json({ stable: { available: true, version: 'v3.23.0', release_url: '', release_notes: '' } })))
    await act(async () => reads[0].resolve(Response.json({ stable: { available: true, version: 'v1.0.0', release_url: '', release_notes: '' } })))
    assert.match(container.textContent, /v3.23.0/)
    assert.doesNotMatch(container.textContent, /v1.0.0/)
    assert.deepEqual(writes, [])
    const install = [...container.querySelectorAll('button')].find(item => item.textContent.trim() === 'Install')!
    await act(async () => install.click())
    assert.match(win.document.querySelector('[role="dialog"]')!.textContent, /Installing Update/)
    await act(async () => resolveInternet(Response.json({ connected: false })))
    assert.equal(win.document.querySelector('[role="dialog"]'), null)
    assert.match(container.textContent, /No internet connection/)
    assert.deepEqual(writes, [], 'a failed preflight must not POST the update')
  } finally {
    const { wsClient } = await import('../../../../lib/ws.ts')
    wsClient.disconnect()
    await act(async () => root.unmount())
    resetConfigDraftForTests()
    globalThis.fetch = oldFetch
    for (const [key, descriptor] of descriptors) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
    win.close()
  }
})

test('a developer build offers the way back to the latest pre-release as well as the official release', async () => {
  const win = new Window({ url: 'http://localhost/settings?area=updates' })
  class TestSocket { static OPEN = 1; readyState = 1; close() {}; send() {}; addEventListener() {}; removeEventListener() {} }
  const values = { window: win, document: win.document, navigator: win.navigator, localStorage: win.localStorage, WebSocket: TestSocket, IS_REACT_ACT_ENVIRONMENT: true }
  const descriptors = Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const oldFetch = globalThis.fetch
  let status: Record<string, unknown> = {}
  globalThis.fetch = (input) => {
    const url = String(input)
    if (url === '/api/system/update-status') return Promise.resolve(Response.json(status))
    if (url === '/api/system/version') return Promise.resolve(Response.json({ version: '2026.50.7d', developer_build: true, device_mark: '3878', boot_id: 'boot' }))
    return Promise.resolve(Response.json({}))
  }
  const { createRoot } = await import('react-dom/client')
  const { default: UpdatesArea } = await import('../../../../pages/settings/areas/UpdatesArea.tsx')
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
  const buttons = (container: HTMLElement) => [...container.querySelectorAll('button')].map(item => item.textContent?.trim())
  const official = { version: 'v2026.49.4', release_url: '', release_notes: '' }
  async function render(reply: Record<string, unknown>) {
    status = reply
    resetConfigDraftForTests()
    const container = win.document.createElement('div') as unknown as HTMLElement
    win.document.body.append(container as never)
    const root = createRoot(container)
    await act(async () => root.render(createElement(UpdatesArea)))
    await settle()
    return { container, root }
  }
  try {
    // The Pi takes pre-releases and the build was made on one: both ways back.
    const both = await render({ revert_stable: official, revert_prerelease: { version: 'v2026.50.2', release_url: '', release_notes: '' } })
    assert.ok(buttons(both.container).includes('Return to pre-release v2026.50.2'))
    assert.ok(buttons(both.container).includes('Return to official release'))
    await act(async () => both.root.unmount())

    // No pre-release to go back to: the official release only, as before.
    const one = await render({ revert_stable: official })
    assert.ok(buttons(one.container).includes('Return to official release'))
    assert.equal(buttons(one.container).some(label => label?.startsWith('Return to pre-release')), false)
    await act(async () => one.root.unmount())
  } finally {
    const { wsClient } = await import('../../../../lib/ws.ts')
    wsClient.disconnect()
    resetConfigDraftForTests()
    globalThis.fetch = oldFetch
    for (const [key, descriptor] of descriptors) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
    win.close()
  }
})
