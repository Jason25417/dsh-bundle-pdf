import { createDom } from '../../../../support/dom.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { DocumentIndexSettings } from '../../../../../src/surfaces/client/indexing/DocumentIndexSettings.tsx'
import { readerLocales } from '../../../../../src/surfaces/client/viewer/locales.ts'
import type { PdfDocumentIndexPolicy } from '../../../../../src/contracts/indexing.ts'
import type { ReaderIndexingControl } from '../../../../../src/surfaces/client/viewer/controllers/use-reader-indexing.tsx'

const defaults: PdfDocumentIndexPolicy = { indexScanPages: false, indexImageDescriptions: false }
const scanLabel = 'Text recognition (OCR)', imageLabel = 'Image descriptions'
const t = (key: string) => readerLocales.en[key] ?? key
interface Pending {
  kind: 'configure' | 'defaults'
  policy?: PdfDocumentIndexPolicy
  resolve(accepted: boolean): void
  reject(error: unknown): void
}

async function withSettings(run: (fixture: {
  container: HTMLElement
  pending: Pending[]
  calls: Array<{ kind: Pending['kind']; policy?: PdfDocumentIndexPolicy }>
  control: () => ReaderIndexingControl
  makeControl(identity: string, policy?: PdfDocumentIndexPolicy): ReaderIndexingControl
  render(control?: ReaderIndexingControl, reusable?: boolean): Promise<void>
  button(label: string): HTMLButtonElement
  toggle(label: string): HTMLInputElement
  click(element: HTMLElement): Promise<void>
  accept(policy: PdfDocumentIndexPolicy): Promise<void>
  work: { starts: number; rebuilds: number }
}) => Promise<void>) {
  const { dom, restore: restoreDom, install: installDom } = createDom('<!doctype html><html><body><div id="root"></div></body></html>', { globals: [] })

  installDom({ window: dom, document: dom.document, HTMLElement: dom.HTMLElement,
    Element: dom.Element, Node: dom.Node, Event: dom.Event, MouseEvent: dom.MouseEvent, IS_REACT_ACT_ENVIRONMENT: true })
  const container = dom.document.getElementById('root')!, root = createRoot(container)
  const pending: Pending[] = [], calls: Array<{ kind: Pending['kind']; policy?: PdfDocumentIndexPolicy }> = []
  const work = { starts: 0, rebuilds: 0 }
  const request = (kind: Pending['kind'], policy?: PdfDocumentIndexPolicy) => {
    calls.push({ kind, ...(policy ? { policy: structuredClone(policy) } : {}) })
    return new Promise<boolean>((resolve, reject) => { pending.push({ kind, policy, resolve, reject }) })
  }
  const makeControl = (identity: string, policy = defaults): ReaderIndexingControl => ({
    enabled: true, disabled: false, label: 'Update index', statusLabel: 'Index ready',
    onStart() { work.starts++ }, onRebuild() { work.rebuilds++ },
    configuration: { identity, disabled: false, saving: false,
      value: { documentId: identity, revision: 7, policy, enabled: true },
      configure: policy => request('configure', policy), useDefaults: () => request('defaults') },
  })
  let control = makeControl('session:document')
  const render = async (next = control, reusable = false) => {
    control = next
    await act(async () => root.render(React.createElement(DocumentIndexSettings, {
      key: control.configuration?.identity ?? 'legacy', control, reusable, t,
    })))
  }
  const button = (label: string) => {
    const element = [...container.querySelectorAll('button')].find(button => button.textContent === label)
    assert.ok(element, `${label} button must be rendered`)
    return element
  }
  const toggle = (label: string) => {
    const element = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(input => {
      const ids = input.getAttribute('aria-labelledby')?.split(/\s+/)
      const name = ids?.map(id => {
        const label = dom.document.getElementById(id)?.cloneNode(true) as HTMLElement | undefined
        label?.querySelectorAll('[aria-hidden="true"]').forEach(element => element.remove())
        return label?.textContent ?? ''
      }).join(' ') ?? input.closest('label')?.textContent
      return name === label
    })
    assert.ok(element, `${label} checkbox must be rendered`)
    return element
  }
  const click = async (element: HTMLElement) => { await act(async () => { element.click() }) }
  try {
    await render()
    await run({ container, pending, calls, control: () => control, makeControl, render, button, toggle, click, work,
      async accept(policy) {
        const operation = pending.shift()!
        assert.ok(operation, 'there must be a real pending settings request')
        const configuration = control.configuration!
        await render({ ...control, configuration: { ...configuration, value: { ...configuration.value,
          revision: configuration.value.revision + 1, policy } } })
        await act(async () => { operation.resolve(true) })
      },
    })
  } finally {
    await act(async () => root.unmount())
    restoreDom()

  }
}

test('the PDF sidebar contains only two independent content switches and never chooses or configures engines', async () => {
  await withSettings(async f => {
    const disclosure = f.container.querySelector('details')!
    assert.equal(disclosure.open, false)
    const summary = disclosure.querySelector('summary')!
    assert.match(summary.textContent!, /Index content.*Original text/)
    await f.click(summary)
    assert.equal(disclosure.open, true)
    assert.equal(f.container.querySelectorAll('input[type="checkbox"]').length, 2)
    assert.equal(f.container.querySelector('select,input:not([type="checkbox"]),textarea'), null)
    assert.doesNotMatch(f.container.textContent ?? '', /Embedding engine|OCR engine|Image understanding engine|endpoint|API key|Provider|Model/)
    await f.click(f.toggle(scanLabel))
    const scanned = { ...defaults, indexScanPages: true }
    assert.deepEqual(f.calls, [{ kind: 'configure', policy: scanned }])
    assert.equal(f.button('Update index').disabled, true)
    await f.accept(scanned)
    assert.match(summary.textContent!, /Original text · OCR/)
    await f.click(f.toggle(imageLabel))
    const visual = { ...scanned, indexImageDescriptions: true }
    assert.deepEqual(f.calls.at(-1), { kind: 'configure', policy: visual })
    await f.accept(visual)
    await f.click(f.toggle(scanLabel))
    assert.equal(f.toggle(imageLabel).checked, true, 'the image switch remains independent of OCR')
    await f.accept({ ...visual, indexScanPages: false })
    assert.equal(f.container.querySelector('select'), null, 'enabling either content source never reveals an engine selector')
    assert.deepEqual(f.work, { starts: 0, rebuilds: 0 }, 'saving switches must not start model work')
    await f.click(f.button('Update index'))
    await f.click(f.button('Rebuild index'))
    assert.deepEqual(f.work, { starts: 1, rebuilds: 1 })
  })
})

test('a reusable index exposes one maintenance action and keeps active work outside the folded content settings', async () => {
  await withSettings(async f => {
    const control = f.control()
    await f.render({ ...control, taskState: 'ready' }, true)
    const disclosure = f.container.querySelector('details')!
    assert.equal(disclosure.open, false)
    assert.equal(f.container.querySelector('.dsh-pdf-index-primary-action'), null)
    assert.equal(f.button('Rebuild index').closest('details'), null)
    await f.click(f.button('Rebuild index'))
    assert.deepEqual(f.work, { starts: 0, rebuilds: 1 })

    let cancelled = false
    await f.render({ ...control, taskState: 'running', statusLabel: 'Reading new pages…',
      progress: '25/326', onCancel() { cancelled = true } }, true)
    assert.match(f.container.querySelector('[role="status"]')!.textContent!, /Reading new pages/)
    assert.equal(f.container.querySelector('.dsh-pdf-index-task-progress')!.textContent, '25/326')
    assert.equal(f.container.querySelector('.dsh-pdf-index-primary-action'), null)
    await f.click(f.button('Cancel indexing'))
    assert.equal(cancelled, true)

    await f.render({ ...control, taskState: 'cancelled', label: 'Resume indexing', statusLabel: 'Indexing cancelled' }, true)
    assert.equal(f.button('Resume indexing').closest('details'), null)
    await f.click(f.button('Resume indexing'))
    assert.deepEqual(f.work, { starts: 1, rebuilds: 1 })
  })
})

test('a failed content choice retains its value and retries the exact two-flag policy', async () => {
  await withSettings(async f => {
    await f.click(f.toggle(scanLabel))
    await act(async () => { f.pending.shift()!.reject(new Error('Index settings changed')) })
    assert.equal(f.toggle(scanLabel).checked, true)
    assert.match(f.container.querySelector('[role="alert"]')!.textContent ?? '', /Index settings changed/)
    assert.match(f.container.textContent ?? '', /Settings could not be saved/)
    assert.equal(f.button('Update index').disabled, true)
    assert.equal(f.button('Rebuild index').disabled, true)
    await f.click(f.button('Retry saving'))
    assert.deepEqual(f.calls[1], f.calls[0])
    await f.accept({ ...defaults, indexScanPages: true })
    assert.equal(f.container.querySelector('[role="alert"]'), null)
    assert.equal(f.button('Update index').disabled, false)
    assert.deepEqual(f.work, { starts: 0, rebuilds: 0 })
  })
})

test('retry merges the changed switch with an unrelated mirror-view change', async () => {
  await withSettings(async f => {
    await f.click(f.toggle(scanLabel))
    await act(async () => { f.pending.shift()!.reject(new Error('settings revision changed')) })
    const control = f.control(), configuration = control.configuration!
    const mirrored = { ...defaults, indexImageDescriptions: true }
    await f.render({ ...control, configuration: { ...configuration, value: { ...configuration.value,
      revision: configuration.value.revision + 1, policy: mirrored } } })
    assert.equal(f.toggle(scanLabel).checked, true)
    assert.equal(f.toggle(imageLabel).checked, true)
    await f.click(f.button('Retry saving'))
    const merged = { ...mirrored, indexScanPages: true }
    assert.deepEqual(f.calls[1], { kind: 'configure', policy: merged })
    await f.accept(merged)
    assert.equal(f.container.querySelector('[role="alert"]'), null)
    assert.deepEqual(f.work, { starts: 0, rebuilds: 0 })
  })
})

test('an older acknowledgement cannot clear a newer content choice', async () => {
  await withSettings(async f => {
    await f.click(f.toggle(scanLabel))
    await f.click(f.toggle(imageLabel))
    await act(async () => { f.pending.shift()!.resolve(true) })
    assert.equal(f.toggle(scanLabel).checked, true)
    assert.equal(f.toggle(imageLabel).checked, true)
    assert.equal(f.button('Update index').disabled, true)
    await f.accept({ indexScanPages: true, indexImageDescriptions: true })
    assert.equal(f.button('Update index').disabled, false)
  })
})

test('defaults remain Host-owned and can be retried after failure', async () => {
  await withSettings(async f => {
    await f.render(f.makeControl('session:document', { indexScanPages: true, indexImageDescriptions: true }))
    await f.click(f.button('Use current defaults'))
    assert.deepEqual(f.calls, [{ kind: 'defaults' }])
    assert.equal(f.toggle(scanLabel).checked, true)
    await act(async () => { f.pending.shift()!.reject('Defaults were changed') })
    assert.match(f.container.querySelector('[role="alert"]')!.textContent ?? '', /Defaults were changed/)
    await f.click(f.button('Retry saving'))
    assert.deepEqual(f.calls, [{ kind: 'defaults' }, { kind: 'defaults' }])
    await f.accept(defaults)
    assert.equal(f.container.querySelector('[role="alert"]'), null)
    assert.equal(f.toggle(scanLabel).checked, false)
    assert.equal(f.toggle(imageLabel).checked, false)
    assert.deepEqual(f.work, { starts: 0, rebuilds: 0 })
  })
})

test('an unaccepted save remains retryable instead of leaving a permanently pending local switch', async () => {
  await withSettings(async f => {
    await f.click(f.toggle(imageLabel))
    await act(async () => { f.pending.shift()!.resolve(false) })
    assert.equal(f.toggle(imageLabel).checked, true)
    assert.match(f.container.querySelector('[role="alert"]')!.textContent ?? '', /Settings could not be saved/)
    await f.click(f.button('Retry saving'))
    assert.deepEqual(f.calls[1], f.calls[0])
    await f.accept({ ...defaults, indexImageDescriptions: true })
    assert.equal(f.container.querySelector('[role="alert"]'), null)
  })
})

test('global engine disable leaves document content choices editable but hides model-work commands', async () => {
  await withSettings(async f => {
    const control = f.control(), configuration = control.configuration!
    await f.render({ ...control, enabled: false, disabled: true, configuration: { ...configuration,
      value: { ...configuration.value, enabled: false } } })
    assert.equal(f.container.querySelector('select'), null)
    assert.equal(f.toggle(scanLabel).disabled, false)
    assert.equal(f.toggle(imageLabel).disabled, false)
    assert.equal([...f.container.querySelectorAll('button')].some(button => /Update index|Rebuild index/.test(button.textContent ?? '')), false)
    assert.equal(f.container.querySelector('.dsh-pdf-index-impact'), null)
    assert.doesNotMatch(f.container.textContent ?? '', /existing index is still using its previous settings|Update to encode/)
    assert.doesNotMatch(f.container.textContent ?? '', /Settings saved/)
    await f.click(f.toggle(scanLabel))
    assert.deepEqual(f.calls, [{ kind: 'configure', policy: { ...defaults, indexScanPages: true } }])
    await f.accept({ ...defaults, indexScanPages: true })
    assert.deepEqual(f.work, { starts: 0, rebuilds: 0 })
  })
})

for (const late of ['accepted', 'rejected', 'unaccepted'] as const) test(`a different PDF ignores the previous PDF's late ${late} switch save`, async () => {
  await withSettings(async f => {
    await f.click(f.toggle(scanLabel))
    const previous = f.pending.shift()!
    await f.render(f.makeControl('another-session:another-document'))
    await act(async () => { if (late === 'rejected') previous.reject(new Error('old failure')); else previous.resolve(late === 'accepted') })
    assert.equal(f.toggle(scanLabel).checked, false)
    assert.equal(f.toggle(imageLabel).checked, false)
    assert.equal(f.container.querySelector('[role="alert"]'), null)
    assert.equal(f.calls.length, 1)
    assert.deepEqual(f.work, { starts: 0, rebuilds: 0 })
  })
})

test('apply-update action inside settings uses updateDisabled or falls back to disabled', async () => {
  await withSettings(async f => {
    let updates = 0
    const control = f.control()
    await f.render({ ...control, disabled: false, onUpdate() { updates++ } })
    const summary = f.container.querySelector<HTMLElement>('details summary')!
    await f.click(summary)
    const apply = f.button('Apply new settings and update index')
    assert.equal(apply.disabled, false)
    await f.click(apply)
    assert.equal(updates, 1)
    await f.render({ ...control, disabled: true, onUpdate() { updates++ } })
    assert.equal(f.button('Apply new settings and update index').disabled, true)
    await f.render({ ...control, disabled: false, updateDisabled: true, onUpdate() { updates++ } })
    assert.equal(f.button('Apply new settings and update index').disabled, true)
  })
})
