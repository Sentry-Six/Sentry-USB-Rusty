import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { act, createElement, StrictMode } from 'react'
import { Window } from 'happy-dom'

const STAGED = {
  version: '2026.49.5d', developer_build: true, built_at: '2026-12-06T18:04:00Z', commit: 'b5341f24da3d',
  note: 'Possible fix for the Wi-Fi drop', installed_version: '2026.49.5', newer_than_installed: false,
  board: 'linux-arm64-a76', has_board_build: true, checksums_ok: true, boards: [], files: [], size: 4, uploaded_at: '2026-12-06T18:05:00Z',
}

class FakeXHR {
  static sent: FakeXHR[] = []
  method = ''
  url = ''
  headers: Record<string, string> = {}
  body: unknown = null
  status = 0
  responseText = ''
  upload: { onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  open(method: string, url: string) { this.method = method; this.url = url }
  setRequestHeader(name: string, value: string) { this.headers[name] = value }
  send(body: unknown) { this.body = body; FakeXHR.sent.push(this) }
  abort() { this.onabort?.() }
  answer(status: number, body: unknown) { this.status = status; this.responseText = JSON.stringify(body); this.onload?.() }
}

type Route = (init?: RequestInit) => Response | Promise<Response>

async function setup(routes: Record<string, Route>) {
  const win = new Window({ url: 'http://localhost/settings?area=updates' })
  const sockets: { onmessage: ((event: { data: string }) => void) | null; onclose: (() => void) | null }[] = []
  class TestSocket {
    static OPEN = 1
    readyState = 1
    onmessage = null
    onclose = null
    constructor() { sockets.push(this) }
    close() {}
    send() {}
  }
  const values = { window: win, document: win.document, navigator: win.navigator, localStorage: win.localStorage, WebSocket: TestSocket, XMLHttpRequest: FakeXHR, IS_REACT_ACT_ENVIRONMENT: true }
  const descriptors = Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value })
  FakeXHR.sent = []
  const oldFetch = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = async (input, init) => {
    const key = `${init?.method ?? 'GET'} ${String(input)}`
    calls.push(key)
    const route = routes[key]
    return route ? route(init) : Response.json({})
  }
  const { createRoot } = await import('react-dom/client')
  const { InstallFromFile } = await import('./InstallFromFile.tsx')
  const container = win.document.createElement('div')
  win.document.body.append(container)
  const root = createRoot(container)
  await act(async () => root.render(createElement(StrictMode, {}, createElement(InstallFromFile))))
  const button = (text: string) => [...container.querySelectorAll('button')].find(item => item.textContent.trim() === text)
  const statusMessage = async (data: unknown) => {
    await act(async () => { for (const socket of sockets) socket.onmessage?.({ data: JSON.stringify({ type: 'update_status', data }) }) })
  }
  return {
    win, container, calls, button, statusMessage,
    async close() {
      const { wsClient } = await import('../../../../lib/ws.ts')
      wsClient.disconnect()
      await act(async () => root.unmount())
      globalThis.fetch = oldFetch
      for (const [key, descriptor] of descriptors) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
      await win.happyDOM.close()
    },
  }
}

test('a staged file is shown on load with its details, a caution when it is not newer, and Discard clears it', async () => {
  const page = await setup({
    'GET /api/system/update-file': () => Response.json({ staged: STAGED }),
    'DELETE /api/system/update-file': () => Response.json({ success: true }),
  })
  try {
    const text = page.container.textContent
    for (const part of ['2026.49.5d', 'developer build', 'Possible fix for the Wi-Fi drop', 'b5341f24da3d', '2026.49.5', 'Not newer than the installed version.', 'Only install builds from someone you trust.']) {
      assert.ok(text.includes(part), `shows ${part}`)
    }
    assert.doesNotMatch(text, /sign/i)
    assert.ok(page.button('Install'))
    await act(async () => page.button('Discard')!.click())
    assert.ok(page.calls.includes('DELETE /api/system/update-file'))
    assert.match(page.container.textContent, /Drop an update \.zip/)
    assert.equal(page.button('Install'), undefined)
  } finally {
    await page.close()
  }
})

test('a chosen file uploads as the raw body with progress; a refusal shows the server sentence, then a good one is staged', async () => {
  const page = await setup({ 'GET /api/system/update-file': () => Response.json({ staged: null }) })
  try {
    assert.match(page.container.textContent, /Drop an update \.zip/)
    const input = page.container.querySelector('input[type="file"]') as unknown as HTMLInputElement
    assert.equal(input.getAttribute('accept'), '.zip,application/zip')
    const choose = async (file: File) => {
      Object.defineProperty(input, 'files', { configurable: true, value: [file] })
      await act(async () => { input.dispatchEvent(new page.win.Event('change', { bubbles: true }) as unknown as Event) })
    }
    const file = new File([new Uint8Array(1000)], 'update.zip', { type: 'application/zip' })
    await choose(file)
    const xhr = FakeXHR.sent[0]
    assert.equal(xhr.method, 'POST')
    assert.equal(xhr.url, '/api/system/update-file')
    assert.equal(xhr.body, file, 'the zip is the request body, not a form')
    await act(async () => xhr.upload.onprogress!({ lengthComputable: true, loaded: 400, total: 1000 }))
    assert.equal(page.container.querySelector('[role="progressbar"]')!.getAttribute('aria-valuenow'), '40')
    assert.equal(page.button('Choose file')!.disabled, true)
    await act(async () => xhr.answer(400, { error: "This file isn't a Sentry USB update." }))
    assert.equal(page.container.querySelector('[role="alert"]')!.textContent, "This file isn't a Sentry USB update.")
    assert.equal(page.container.querySelector('[role="progressbar"]'), null)

    await choose(file)
    await act(async () => FakeXHR.sent[1].answer(200, { ...STAGED, developer_build: false, newer_than_installed: true, version: '2026.50.1' }))
    const text = page.container.textContent
    assert.match(text, /2026\.50\.1/)
    assert.doesNotMatch(text, /developer build/)
    assert.doesNotMatch(text, /Not newer/)
    assert.equal(page.container.querySelector('[role="alert"]'), null)
  } finally {
    await page.close()
  }
})

/** Lets the restart watch's requests, which run one after another, finish. */
async function settle() {
  for (let i = 0; i < 10; i++) await act(async () => { await new Promise((resolve) => setImmediate(resolve)) })
}

test('Install starts the install and follows progress through the restart to the new version', async () => {
  let bootId = 'boot-before'
  let version = '2026.49.5'
  const page = await setup({
    'GET /api/system/update-file': () => Response.json({ staged: STAGED }),
    'GET /api/system/version': () => Response.json({ version, boot_id: bootId }),
    'GET /api/setup/status': () => Response.json({ boot_id: bootId }),
    'POST /api/system/update-file/install': () => Response.json({ status: 'started' }),
  })
  const reload = mock.fn()
  Object.defineProperty(page.win.location, 'reload', { configurable: true, value: reload })
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  try {
    await act(async () => page.button('Install')!.click())
    assert.ok(page.calls.includes('POST /api/system/update-file/install'))
    const dialog = () => page.win.document.querySelector('[role="dialog"]')?.textContent ?? ''
    assert.match(dialog(), /Installing Update/)
    await page.statusMessage({ status: 'downloading', percent: 40, message: 'Unpacking' })
    assert.match(dialog(), /40%/)
    await page.statusMessage({ status: 'restarting' })
    assert.match(dialog(), /Restarting Pi/)
    await act(async () => mock.timers.tick(3000))
    assert.match(dialog(), /Waiting for Pi to come back online/)
    // Same boot: not done yet.
    await settle()
    await act(async () => mock.timers.tick(1500))
    await settle()
    assert.match(dialog(), /Waiting for Pi/)
    bootId = 'boot-after'
    version = '2026.49.5d'
    await act(async () => mock.timers.tick(1500))
    await settle()
    assert.match(dialog(), /Update complete/)
    assert.match(dialog(), /2026\.49\.5d/)
    await act(async () => mock.timers.tick(1500))
    assert.equal(reload.mock.callCount(), 1)
  } finally {
    mock.timers.reset()
    await page.close()
  }
})

test('a browser signed out by the restart is sent to the login page as soon as the Pi is back', async () => {
  let bootId = 'boot-before'
  let version = '2026.49.5'
  const page = await setup({
    'GET /api/system/update-file': () => Response.json({ staged: STAGED }),
    'GET /api/system/version': () => bootId === 'boot-after'
      ? Response.json({ error: 'Authentication required' }, { status: 401 })
      : Response.json({ version, boot_id: bootId }),
    'GET /api/setup/status': () => Response.json({ boot_id: bootId }),
    'POST /api/system/update-file/install': () => Response.json({ status: 'started' }),
  })
  const reload = mock.fn()
  Object.defineProperty(page.win.location, 'reload', { configurable: true, value: reload })
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  try {
    await act(async () => page.button('Install')!.click())
    assert.ok(page.calls.includes('POST /api/system/update-file/install'))
    const dialog = () => page.win.document.querySelector('[role="dialog"]')?.textContent ?? ''
    assert.match(dialog(), /Installing Update/)
    await page.statusMessage({ status: 'downloading', percent: 40, message: 'Unpacking' })
    assert.match(dialog(), /40%/)
    await page.statusMessage({ status: 'restarting' })
    assert.match(dialog(), /Restarting Pi/)
    await act(async () => mock.timers.tick(3000))
    assert.match(dialog(), /Waiting for Pi to come back online/)
    // Same boot: not done yet.
    await settle()
    await act(async () => mock.timers.tick(1500))
    await settle()
    assert.match(dialog(), /Waiting for Pi/)
    bootId = 'boot-after'
    version = '2026.49.5d'
    await act(async () => mock.timers.tick(1500))
    await settle()
    assert.equal(reload.mock.callCount(), 1)
  } finally {
    mock.timers.reset()
    await page.close()
  }
})

test('a refused install shows the server sentence and closes progress', async () => {
  const page = await setup({
    'GET /api/system/update-file': () => Response.json({ staged: STAGED }),
    'GET /api/system/version': () => Response.json({ version: '2026.49.5', boot_id: 'boot' }),
    'POST /api/system/update-file/install': () => Response.json({ error: 'Update already in progress' }, { status: 409 }),
  })
  try {
    await act(async () => page.button('Install')!.click())
    assert.equal(page.win.document.querySelector('[role="dialog"]'), null)
    assert.equal(page.container.querySelector('[role="alert"]')!.textContent, 'Update already in progress')
  } finally {
    await page.close()
  }
})
