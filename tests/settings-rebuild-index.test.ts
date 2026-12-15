import { createDom } from './support/dom.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import React, { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Settings, type ConfigForm, type ConfigFormSnapshot } from '../src/surfaces/client/settings/Settings.tsx'
import { defaultSettings } from '../src/shared/contracts.ts'

const ready = (): ConfigFormSnapshot => ({ status: 'ready', value: { ...defaultSettings },
  base: {}, user: {}, writable: true, revision: 1 })
const formFor = (snapshot: ConfigFormSnapshot): ConfigForm => ({ getSnapshot: () => snapshot,
  subscribe: () => () => {}, mutate: async () => true })

test('a settings connection without index management does not advertise an unusable action', () => {
  const html = renderToStaticMarkup(React.createElement(Settings, { form: formFor(ready()), t: key => key, translationEngines: [] }))
  assert.equal(html.includes('清除全部索引缓存'), false)
})

test('index rebuild settings show progress and recovery, fence duplicates, and cancel when their owner changes', async () => {
  const { dom, restore: restoreDom } = createDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.document.getElementById('root')!, root = createRoot(container)
  const configuredSnapshot: ConfigFormSnapshot = { ...ready(), value: { ...defaultSettings,
    embeddingEngine: 'local-qwen3-embedding', engineConfigurations: { embedding: { 'local-qwen3-embedding': {
      endpoint: 'http://localhost:8001/v1',
    } } } } }
  const mutations: unknown[] = []
  let accepted = configuredSnapshot
  const listeners = new Set<() => void>()
  let owner: ConfigForm = { getSnapshot: () => accepted,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    async mutate(operations) {
      mutations.push(operations)
      const value = { ...accepted.value } as Record<string, unknown>
      for (const operation of operations) {
        if (operation.op === 'set') value[String(operation.path[0])] = operation.value
        else delete value[String(operation.path[0])]
      }
      accepted = { ...accepted, value: value as unknown as typeof defaultSettings, revision: Number(accepted.revision) + 1 }
      for (const listener of listeners) listener()
      return true
    } }
  let calls = 0, signal!: AbortSignal, finish!: () => void
  let perform = async () => new Promise<void>(resolve => { finish = resolve })
  const rebuildRetrievalIndex = (active: AbortSignal) => { calls++; signal = active; return perform() }
  const render = () => root.render(React.createElement(Settings, { form: owner, t: key => key,
    translationEngines: [], rebuildRetrievalIndex, engineCatalog: { revision: 'service', engines: {
      ocr: [], image: [], translation: [], embedding: [
        { id: 'none', name: 'Disabled', version: '1', execution: 'disabled' },
        { id: 'local-qwen3-embedding', name: 'Embedding service', version: '1', execution: 'service',
          configurationFields: [{ key: 'endpoint', label: 'Embedding endpoint', type: 'string' }] },
      ],
    } } }))
  const button = (label: string) => {
    const control = [...container.querySelectorAll('button')].find(node => node.textContent === label)
    assert.ok(control, `button ${label} exists`)
    return control
  }
  let unmounted = false
  try {
    await act(async () => { render() })
    const endpoint = container.querySelector<HTMLInputElement>('input[id$="-embedding-endpoint"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')!.set!.call(endpoint, 'https://provider.example/v1/embeddings')
      endpoint.dispatchEvent(new dom.Event('input', { bubbles: true }))
    })
    await act(async () => { endpoint.dispatchEvent(new dom.FocusEvent('focusout', { bubbles: true })) })
    assert.equal(mutations.length, 1, 'a valid endpoint edit is saved')
    assert.match(JSON.stringify(mutations[0]), /provider\.example/)
    assert.match(container.textContent ?? '', /不会修改 PDF 或草稿/)
    await act(async () => { button('清除全部索引缓存').click(); button('清除全部索引缓存').click() })
    assert.equal(calls, 1)
    assert.equal(button('正在清除索引缓存…').disabled, true)
    assert.equal(container.querySelector<HTMLInputElement>('input[id$="-historyCapacity"]')!.disabled, true)
    await act(async () => { finish() })
    assert.match(container.textContent ?? '', /索引缓存已清除。/)
    assert.equal(button('清除全部索引缓存').disabled, false)

    perform = async () => { throw new Error('Host unavailable') }
    await act(async () => { button('清除全部索引缓存').click() })
    assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /无法重建索引：Host unavailable/)
    assert.equal(container.textContent?.includes('索引缓存已清除，将在后台或下次检索时重建'), false)

    // Unsaved configuration cannot be mistaken for the configuration being rebuilt.
    const input = container.querySelector<HTMLInputElement>('input[id$="-historyCapacity"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')!.set!.call(input, '66')
      input.dispatchEvent(new dom.Event('input', { bubbles: true }))
    })
    assert.equal(button('清除全部索引缓存').disabled, true)
    await act(async () => { button('撤销修改').click() })
    assert.equal(button('清除全部索引缓存').disabled, false)

    perform = async () => new Promise<void>(resolve => { finish = resolve })
    await act(async () => { button('清除全部索引缓存').click() })
    const oldSignal = signal
    owner = formFor(ready())
    await act(async () => { render() })
    assert.equal(oldSignal.aborted, true)
    assert.equal(button('清除全部索引缓存').disabled, false)
    await act(async () => { finish() })
    assert.equal(container.textContent?.includes('索引缓存已清除，将在后台或下次检索时重建'), false,
      'late completion cannot publish success into a replacement settings owner')
    owner = formFor({ ...ready(), writable: false })
    await act(async () => { render() })
    assert.equal(button('清除全部索引缓存').disabled, true)
    owner = formFor(ready())
    await act(async () => { render() })
    await act(async () => { button('清除全部索引缓存').click() })
    await act(async () => { root.unmount(); unmounted = true })
    assert.equal(signal.aborted, true)
    finish()
  } finally {
    if (!unmounted) await act(async () => { root.unmount() })
    restoreDom()

  }
})

test('embedding connection checks report each status, surface errors, fence duplicates, and cancel on owner replacement', async () => {
  const { dom, restore: restoreDom } = createDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.document.getElementById('root')!, root = createRoot(container)
  let owner: ConfigForm = formFor(ready())
  let calls = 0, signal!: AbortSignal
  let finish!: (value: { status: 'available' | 'disabled' | 'not-configured' | 'unavailable' }) => void
  let perform: () => Promise<{ status: 'available' | 'disabled' | 'not-configured' | 'unavailable' }> =
    () => new Promise(resolve => { finish = resolve })
  const testEmbedding = (active: AbortSignal) => { calls++; signal = active; return perform() }
  const render = () => root.render(React.createElement(Settings, { form: owner, t: key => key,
    translationEngines: [], testEmbedding }))
  const button = (label: string) => {
    const control = [...container.querySelectorAll('button')].find(node => node.textContent === label)
    assert.ok(control, `button ${label} exists`)
    return control
  }
  let unmounted = false
  try {
    await act(async () => { render() })
    await act(async () => { button('测试服务器连接').click(); button('测试服务器连接').click() })
    assert.equal(calls, 1)
    assert.ok(button('正在测试服务器…').disabled)
    await act(async () => { finish({ status: 'available' }) })
    assert.match(container.textContent ?? '', /服务器连接正常。/)

    for (const [status, expected] of [
      ['disabled', '语义检索已禁用。'],
      ['not-configured', 'Embedding 引擎尚未配置。'],
      ['unavailable', '服务器不可用。'],
    ] as const) {
      perform = async () => ({ status })
      await act(async () => { button('测试服务器连接').click() })
      assert.match(container.textContent ?? '', new RegExp(expected))
    }

    perform = async () => { throw new Error('Timed out') }
    await act(async () => { button('测试服务器连接').click() })
    assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /测试失败：Timed out/)

    perform = async () => { throw 'socket closed' }
    await act(async () => { button('测试服务器连接').click() })
    assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /测试失败：socket closed/)

    perform = () => new Promise(resolve => { finish = resolve })
    await act(async () => { button('测试服务器连接').click() })
    const oldSignal = signal
    owner = formFor(ready())
    await act(async () => { render() })
    assert.equal(oldSignal.aborted, true)
    await act(async () => { finish({ status: 'available' }) })
    assert.equal(container.textContent?.includes('服务器连接正常。'), false)

    await act(async () => { button('测试服务器连接').click() })
    await act(async () => { root.unmount(); unmounted = true })
    assert.equal(signal.aborted, true)
    finish({ status: 'available' })
  } finally {
    if (!unmounted) await act(async () => { root.unmount() })
    restoreDom()
  }
})
