import assert from 'node:assert/strict'
import test from 'node:test'
import { register } from 'node:module'
import { act, createElement } from 'react'
import { Window } from 'happy-dom'
import type { SetupFormData } from '../../lib/setup/types.ts'

register(`data:text/javascript,${encodeURIComponent("export async function load(url, context, nextLoad) { return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : nextLoad(url, context) }")}`, import.meta.url)

async function setup() {
  const win = new Window({ url: 'http://localhost/' })
  const values = {
    window: win, document: win.document, navigator: win.navigator, sessionStorage: win.sessionStorage,
    localStorage: win.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
  }
  const descriptors = Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const oldFetch = globalThis.fetch
  const { createRoot } = await import('react-dom/client')
  const container = win.document.createElement('div')
  win.document.body.append(container)
  const root = createRoot(container)
  return { root, container, async cleanup() {
    await act(async () => root.unmount())
    globalThis.fetch = oldFetch
    for (const [key, descriptor] of descriptors) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
    win.close()
  } }
}

function fakeWizard(seen: (SetupFormData | undefined)[]) {
  return ({ initialData }: { initialData?: SetupFormData; onClose: () => void }) => {
    seen.push(initialData)
    return createElement('p', {}, 'wizard')
  }
}

test('after a failed run the wizard opens with the settings the device holds', async () => {
  const dom = await setup()
  const { DeviceSetupWizard } = await import('./DeviceSetupWizard.tsx')
  const reads: { url: string; init?: RequestInit; resolve: (response: Response) => void }[] = []
  globalThis.fetch = (input, init) => new Promise(resolve => { reads.push({ url: String(input), init, resolve }) })
  const seen: (SetupFormData | undefined)[] = []
  try {
    await act(async () => dom.root.render(createElement(DeviceSetupWizard, { onClose: () => {}, Wizard: fakeWizard(seen) })))
    assert.equal(reads.length, 1)
    assert.equal(reads[0].url, '/api/setup/config')
    assert.equal(reads[0].init?.cache, 'no-store')
    assert.doesNotMatch(dom.container.textContent, /wizard/)
    await act(async () => reads[0].resolve(Response.json({
      CAM_SIZE: { value: '128G', active: true },
      MUSIC_SIZE: { value: '8G', active: true },
      USE_EXFAT: { value: 'false', active: true },
      LIGHTSHOW_SIZE: { value: '1G', active: false },
    })))
    assert.match(dom.container.textContent, /wizard/)
    assert.deepEqual(seen.at(-1), { CAM_SIZE: '128G', MUSIC_SIZE: '8G', USE_EXFAT: 'false', ARCHIVE_SYSTEM: 'none' })
  } finally { await dom.cleanup() }
})

test('a config that cannot be read never opens the wizard on defaults, and Retry reads it again', async () => {
  const dom = await setup()
  const { DeviceSetupWizard } = await import('./DeviceSetupWizard.tsx')
  const reads: ((response: Response) => void)[] = []
  globalThis.fetch = () => new Promise(resolve => { reads.push(resolve) })
  const seen: (SetupFormData | undefined)[] = []
  try {
    await act(async () => dom.root.render(createElement(DeviceSetupWizard, { onClose: () => {}, Wizard: fakeWizard(seen) })))
    await act(async () => reads[0](new Response('', { status: 503 })))
    assert.match(dom.container.querySelector('[role="alert"]')!.textContent, /Couldn't read this device's settings/)
    assert.equal(seen.length, 0)
    const retry = [...dom.container.querySelectorAll('button')].find(button => button.textContent.trim() === 'Retry')!
    await act(async () => retry.click())
    assert.equal(reads.length, 2)
    await act(async () => reads[1](Response.json(null)))
    assert.match(dom.container.querySelector('[role="alert"]')!.textContent, /Couldn't read this device's settings/)
    assert.equal(seen.length, 0)
    await act(async () => [...dom.container.querySelectorAll('button')].find(button => button.textContent.trim() === 'Retry')!.click())
    await act(async () => reads[2](Response.json({})))
    assert.match(dom.container.textContent, /wizard/)
    assert.deepEqual(seen, [{ USE_EXFAT: 'false', ARCHIVE_SYSTEM: 'none' }])
  } finally { await dom.cleanup() }
})

test('the wizard starts from a device\'s own settings, and only a new device gets the defaults', async () => {
  const { WIZARD_DEFAULTS, wizardStart } = await import('../../lib/setup/defaults.ts')
  assert.deepEqual(wizardStart({ CAM_SIZE: '12G', USE_EXFAT: 'false' }), { CAM_SIZE: '12G', USE_EXFAT: 'false' })
  assert.deepEqual(wizardStart(), WIZARD_DEFAULTS)
  assert.notEqual(wizardStart(), WIZARD_DEFAULTS)
})

test('a device whose config leaves USE_EXFAT out keeps FAT32 in the wizard, and a new device keeps the defaults', async () => {
  const dom = await setup()
  const { DeviceSetupWizard } = await import('./DeviceSetupWizard.tsx')
  const { SetupWizard } = await import('./SetupWizard.tsx')
  const exfatBox = () => [...dom.container.ownerDocument.querySelectorAll('label')].find(label => /Use ExFAT filesystem/.test(label.textContent))!.querySelector('input')!
  const opened: (SetupFormData | undefined)[] = []
  const atStorage = (props: { initialData?: SetupFormData; onClose: () => void }) => {
    opened.push(props.initialData)
    return createElement(SetupWizard, { ...props, initialStepId: 'storage' })
  }
  globalThis.fetch = async (input) => String(input) === '/api/setup/config'
    ? Response.json({ CAM_SIZE: { value: '12G', active: true } })
    : Response.json({})
  try {
    await act(async () => dom.root.render(createElement(DeviceSetupWizard, { onClose: () => {}, Wizard: atStorage })))
    await act(async () => {})
    assert.deepEqual(opened.at(-1), { CAM_SIZE: '12G', USE_EXFAT: 'false', ARCHIVE_SYSTEM: 'none' })
    assert.equal(exfatBox().checked, false)
    await act(async () => dom.root.render(createElement(SetupWizard, { onClose: () => {}, initialStepId: 'storage' })))
    assert.equal(exfatBox().checked, true)
  } finally { await dom.cleanup() }
})
