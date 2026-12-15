import { DocumentIndexPanel } from '../../../../../src/surfaces/client/indexing/DocumentIndexPanel.tsx'
import type { ReaderIndexingControl } from '../../../../../src/surfaces/client/viewer/controllers/use-reader-indexing.tsx'
import { createDom } from '../../../../support/dom.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { WorkspaceSnapshot } from '../../../../../src/shared/contracts.ts'
import type { HostOcrRecognition } from '../../../../../src/surfaces/client/viewer/ports/ocr.ts'
import { readerSidebarPanels, type ReaderSidebarPanelsOptions } from '../../../../../src/surfaces/client/viewer/components/ReaderSidebarPanels.tsx'

const snapshot = { id: 'doc-1', revision: 1, contentVersion: 'v1', reader: { bytesHash: 'hash-1' } } as WorkspaceSnapshot

async function withPanel(run: (fixture: {
  window: Window & typeof globalThis
  container: HTMLElement
  render(node: React.ReactNode): Promise<void>
}) => Promise<void>) {
  const { dom, restore: restoreDom, install: installDom } = createDom('<!doctype html><html><body><div id="root"></div></body></html>', { globals: [] })

  const values = {
    window: dom, document: dom.document, HTMLElement: dom.HTMLElement, Element: dom.Element,
    Node: dom.Node, MutationObserver: dom.MutationObserver, getComputedStyle: dom.getComputedStyle.bind(dom),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  installDom(values)
  const container = dom.document.getElementById('root')!
  const root = createRoot(container)
  const render = async (node: React.ReactNode) => { await act(async () => root.render(node)) }
  try { await run({ window: dom, container, render }) }
  finally {
    await act(async () => root.unmount())
    restoreDom()

  }
}

function options(): ReaderSidebarPanelsOptions {
  return {
    snapshot, pdf: null, annotations: [], selectedAnnotation: undefined,
    clearAnnotation() {}, selectAnnotation() {}, jump() {}, ocrTranscript: null,
    search: { query: '', setQuery() {}, searching: false, hits: [], searched: false,
      async run() {}, cancel() {}, invalidateDocument() {} },
    translation: { selection: null, begin() {}, beginOcr() { return false }, async translate() { throw new Error('unused') },
      close() {}, reset() {} },
    async rememberTargetLanguage() { return true }, translationEngine: 'dsh-model',
    translationRegistry: { list: () => [] } as unknown as ReaderSidebarPanelsOptions['translationRegistry'],
    t: key => key === 'reader.indexing.pageRange' ? 'Page {range}' : key,
  }
}

test('sidebar panels render their empty states with shared scrolling chrome', async () => {
  await withPanel(async ({ container, render }) => {
    const panels = readerSidebarPanels(options())
    const sharedLayout = () => {
      const panel = container.querySelector('.dsh-pdf-panel')
      const heading = panel?.querySelector('.dsh-pdf-panel-heading')
      const scroll = panel?.querySelector('.dsh-pdf-panel-scroll')
      assert.ok(panel && heading && scroll)
      assert.equal(heading.parentElement, panel)
      assert.equal(scroll.parentElement, panel)
      assert.equal(scroll.contains(heading), false, 'the heading must never be inside scrolling content')
      assert.equal(panel.querySelectorAll('.dsh-pdf-panel-heading').length, 1)
    }
    await render(panels.annotations)
    const annotationsPanel = container.querySelector('.dsh-pdf-comments')
    const heading = annotationsPanel?.querySelector('.dsh-pdf-annotations-heading')
    const scroll = annotationsPanel?.querySelector('.dsh-pdf-panel-scroll')
    assert.ok(heading && scroll)
    assert.equal(heading.parentElement, annotationsPanel)
    assert.equal(scroll.parentElement, annotationsPanel)
    assert.equal(scroll.contains(heading), false)
    sharedLayout()
    await render(panels.ocr)
    assert.match(container.textContent ?? '', /reader\.ocrHint/)
    const ocrPanel = container.querySelector('.dsh-pdf-ocr-scroll')
    const ocrHeading = ocrPanel?.querySelector('.dsh-pdf-panel-heading')
    const ocrScroll = ocrPanel?.querySelector('.dsh-pdf-panel-scroll')
    assert.ok(ocrHeading && ocrScroll)
    assert.equal(ocrHeading.parentElement, ocrPanel)
    assert.equal(ocrScroll.contains(ocrHeading), false)
    sharedLayout()
    await render(panels.search)
    assert.equal(container.querySelector('input')?.placeholder, 'reader.searchPlaceholder')
    assert.equal(container.querySelector('button')?.disabled, true)
    sharedLayout()
    await render(panels.translation)
    assert.match(container.textContent ?? '', /reader\.sidebar\.translationHint/)
    sharedLayout()

    const base = options()
    await render(readerSidebarPanels({ ...base, translation: { ...base.translation,
      selection: { text: 'Selected original '.repeat(100), pages: [1], targetLanguage: 'zh',
        owner: 1, documentId: 'doc-1', contentVersion: 'v1' },
      async translate() { return { text: 'A long translation '.repeat(100), status: 'complete', warnings: [],
        document: { documentId: 'doc-1', contentVersion: 'v1' }, requestId: 1,
        source: { engineId: 'fixture', engineVersion: '1', instanceId: 'test', configurationRevision: '1' } } },
    } }).translation)
    sharedLayout()
    assert.ok(container.querySelector('.dsh-pdf-translation-text'))
    assert.ok(container.querySelector('.dsh-pdf-panel-heading button'), 'translation close action belongs to the fixed heading')
  })
})

test('sidebar uses only the current document OCR transcript and shows search origin', async () => {
  await withPanel(async ({ window, container, render }) => {
    const base = options()
    const translations: unknown[] = []
    const recognition = { documentId: 'doc-1', page: 7, revision: 1, contentVersion: 'v1',
      text: 'Recognized chapter', status: 'complete' as const,
      source: { backendId: 'test-ocr', backendVersion: '1' }, geometry: { status: 'none' as const }, warnings: [] }
    const region: [number, number, number, number] = [0, 0, 20, 20]
    const current = { ...base, ocrTranscript: { result: recognition, region },
      translation: { ...base.translation, beginOcr(result: HostOcrRecognition, range?: { start: number; end: number }) {
        translations.push({ result, range }); return true
      } },
      search: { ...base.search, searched: true, query: 'chapter', hits: [
        { page: 7, source: 'ocr' as const, text: 'Recognized chapter', x: 10, y: 20 },
      ] } }
    const panels = readerSidebarPanels(current)
    await render(panels.ocr)
    assert.match(container.textContent ?? '', /Recognized chapter/)
    assert.match(container.textContent ?? '', /reader\.ocrRegionResult/)
    const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('.dsh-pdf-ocr-actions button')]
      .find(element => element.getAttribute('aria-label') === label || element.textContent === label)!
    await act(async () => { button('reader.ocrTranslateAll').click() })
    assert.deepEqual(translations, [{ result: recognition, range: undefined }])
    const pre = container.querySelector('.dsh-pdf-ocr-transcript')!
    const range = window.document.createRange()
    range.setStart(pre.firstChild!, 11); range.setEnd(pre.firstChild!, recognition.text.length)
    await act(async () => {
      window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range)
      window.document.dispatchEvent(new window.Event('selectionchange'))
    })
    await act(async () => { button('reader.ocrTranslateSelection').click() })
    assert.deepEqual(translations[1], { result: recognition, range: { start: 11, end: recognition.text.length } })
    await render(readerSidebarPanels({ ...current, snapshot: { ...snapshot, revision: 2 } }).ocr)
    assert.equal(button('reader.ocrTranslateAll'), undefined, 'an old OCR revision cannot start translation')
    await render(panels.search)
    assert.match(container.textContent ?? '', /reader\.ocrText/)
    const stale = readerSidebarPanels({ ...current, ocrTranscript: { result: { ...recognition, contentVersion: 'older' }, region: undefined } })
    await render(stale.ocr)
    assert.doesNotMatch(container.textContent ?? '', /Recognized chapter/)
    assert.match(container.textContent ?? '', /reader\.ocrHint/)
  })
})

test('search and OCR restore independent scroll offsets for the displayed result after a remount', async () => {
  await withPanel(async ({ window, container, render }) => {
    Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', { configurable: true, value: 180 })
    const base = options()
    const current: ReaderSidebarPanelsOptions = { ...base, scrollPositions: new WeakMap(),
      search: { ...base.search, searched: true, hits: [{ page: 1, source: 'native', text: 'First hit' }] },
      ocrTranscript: { result: { documentId: 'doc-1', page: 1, revision: 1, contentVersion: 'v1', text: 'Long transcript',
        status: 'complete', source: { backendId: 'fixture', backendVersion: '1' }, geometry: { status: 'none' }, warnings: [] } } }
    const viewport = () => container.querySelector<HTMLElement>('.dsh-pdf-panel-scroll')!
    const scrollTo = (top: number) => {
      viewport().scrollTop = top
      viewport().dispatchEvent(new window.Event('scroll'))
    }
    await render(readerSidebarPanels({ ...current, activeSection: 'search' }).search)
    scrollTo(310)
    await render(readerSidebarPanels({ ...current, activeSection: null }).search)
    scrollTo(0)
    await render(null)
    await render(readerSidebarPanels({ ...current, activeSection: 'ocr' }).ocr)
    assert.equal(viewport().scrollTop, 0)
    scrollTo(84)
    await render(null)
    await render(readerSidebarPanels({ ...current, activeSection: 'search', search: base.search }).search)
    scrollTo(0)
    await render(readerSidebarPanels({ ...current, activeSection: 'search' }).search)
    assert.equal(viewport().scrollTop, 310, 'neither hidden nor empty search content overwrites the saved offset')
    await render(readerSidebarPanels({ ...current, activeSection: 'search', search: { ...current.search,
      hits: [{ page: 2, source: 'ocr', text: 'Another search' }] } }).search)
    assert.equal(viewport().scrollTop, 0, 'a new result starts at the beginning')
    await render(readerSidebarPanels({ ...current, activeSection: 'ocr' }).ocr)
    assert.equal(viewport().scrollTop, 84)
  })
})

test('search results and form route user actions to the Reader controllers', async () => {
  await withPanel(async ({ window, container, render }) => {
    const actions: string[] = []
    const base = options()
    const props: ReaderSidebarPanelsOptions = {
      ...base, pdf: {} as ReaderSidebarPanelsOptions['pdf'],
      search: { ...base.search, query: 'chapter', searched: true, hits: [
        { page: 7, source: 'ocr', text: 'Chapter heading', x: 10, y: 20 },
      ], setQuery: value => actions.push(`query:${value}`), async run() { actions.push('search') } },
      jump: (page, point) => actions.push(`jump:${page}:${point?.x ?? ''}:${point?.y ?? ''}`),
    }
    await render(readerSidebarPanels(props).search)
    await act(async () => container.querySelector<HTMLButtonElement>('.dsh-pdf-search-hit')!.click())
    const form = container.querySelector('form')!
    await act(async () => form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })))
    assert.deepEqual(actions, ['jump:7:10:20', 'search'])
  })
})

function panelsWithIndex(options: ReaderSidebarPanelsOptions & { indexing: ReaderIndexingControl }) {
  return readerSidebarPanels({ ...options, indexPanel: React.createElement(DocumentIndexPanel, {
    key: options.indexing.cache?.identity, control: options.indexing, active: options.activeSection !== null, t: options.t,
  }) })
}

test('semantic index commands belong to Index and do not submit a keyword search', async () => {
  await withPanel(async ({ container, render }) => {
    const calls: string[] = []
    const base = options()
    const indexing = { label: 'Index PDF', statusLabel: 'Not indexed', enabled: true, disabled: false,
      onStart: () => { calls.push('index') } }
    const props = { ...base, indexing, search: { ...base.search, async run() { calls.push('search') } } }
    await render(panelsWithIndex(props).search)
    assert.equal(container.querySelector('.dsh-pdf-index-settings'), null)
    await render(panelsWithIndex(props).index)
    const section = () => container.querySelector<HTMLElement>('[aria-label="reader.indexing.title"]')!
    const button = section().querySelector<HTMLButtonElement>('button')!
    assert.equal(button.type, 'button')
    assert.equal(button.closest('form'), null)
    assert.equal(button.textContent, 'Index PDF')
    await act(async () => { button.click() })
    assert.deepEqual(calls, ['index'])

    await render(panelsWithIndex({ ...props, indexing: { ...indexing, label: 'Rebuild index', statusLabel: 'Index ready' } }).index)
    assert.equal(section().querySelector('button')?.textContent, 'Rebuild index')
    assert.match(section().textContent ?? '', /Index ready/)
    await render(panelsWithIndex({ ...props, indexing: { ...indexing, disabled: true, statusLabel: 'Indexing PDF…' } }).index)
    assert.equal(section().querySelector('button')?.disabled, true)
    await act(async () => { section().querySelector<HTMLButtonElement>('button')!.click() })
    assert.deepEqual(calls, ['index'])

    await render(panelsWithIndex({ ...props, indexing: { ...indexing, enabled: false, disabled: true,
      statusLabel: 'Enable semantic search in PDF settings first' } }).index)
    assert.equal(section().querySelector('button'), null, 'unconfigured engines do not get an unusable command')
    assert.match(section().textContent ?? '', /Enable semantic search/)
    await render(readerSidebarPanels(base).search)
    assert.equal(container.querySelector('.dsh-pdf-index-settings'), null)
  })
})

test('index inventory follows the visible PDF, ignores stale reads and only deletes a confirmed row', async () => {
  await withPanel(async ({ container, render }) => {
    const rows = [
      { id: 'a'.repeat(64), model: 'Embedding A', fromPage: 1, toPage: 4, state: 'reusable' as const, reason: 'ready' as const,
        policy: { indexScanPages: false, indexImageDescriptions: true } },
      { id: 'b'.repeat(64), model: 'Embedding B', fromPage: 2, toPage: 3, state: 'incompatible' as const, reason: 'model-changed' as const,
        policy: { indexScanPages: true, indexImageDescriptions: false } },
    ]
    const base = options()
    const reads: AbortSignal[] = [], removed: string[] = []
    let resolveOld!: (value: { indexes: typeof rows }) => void
    const indexing = { enabled: false, disabled: true, label: '', statusLabel: '', onStart() { assert.fail('implicit build') },
      cache: { identity: 'A', revision: '1',
        inspect(signal: AbortSignal) { reads.push(signal); return new Promise<{ indexes: typeof rows }>(r => { resolveOld = r }) },
        async remove(id: string) { removed.push(id); return { indexes: rows.filter(row => !removed.includes(row.id)) } },
      } }
    const panel = (index: typeof indexing, active: ReaderSidebarPanelsOptions['activeSection']) =>
      panelsWithIndex({ ...base, activeSection: active, indexing: index }).index
    await render(panel(indexing, null))
    assert.equal(reads.length, 0)
    await render(panel(indexing, 'index'))
    assert.equal(reads.length, 1)
    assert.match(container.textContent!, /reader.indexing.checking/)
    const newer = { ...indexing, cache: { ...indexing.cache, identity: 'B', async inspect(signal: AbortSignal) {
      reads.push(signal); return { indexes: rows.filter(row => !removed.includes(row.id)) }
    } } }
    await render(panel(newer, 'index'))
    assert.equal(reads[0]!.aborted, true)
    await act(async () => { resolveOld({ indexes: [] }) })
    const row = () => container.querySelectorAll('li')[1]!
    assert.match(row().textContent!, /incompatible.*Embedding B.*Page 2–3.*reader.indexing.scanShort.*model-changed/)
    assert.equal(row().querySelector('.dsh-pdf-index-delete')!.getAttribute('aria-label'), 'reader.indexing.delete')
    assert.equal(container.querySelectorAll('li').length, 2)
    await act(async () => { row().querySelector('button')!.click() })
    assert.deepEqual(removed, [])
    await render(panel({ ...newer, cache: { ...newer.cache, revision: '2' } }, 'index'))
    assert.ok(row().querySelector('[role="group"]'), 'refreshing the same cached row preserves its confirmation')
    await act(async () => { row().querySelector<HTMLButtonElement>('[role="group"] button')!.click() })
    assert.deepEqual(removed, [])
    await act(async () => { row().querySelector('button')!.click() })
    await act(async () => { row().querySelectorAll<HTMLButtonElement>('[role="group"] button')[1]!.click() })
    assert.deepEqual(removed, [rows[1]!.id])
    assert.equal(container.querySelectorAll('li').length, 1)
    assert.match(container.querySelector('li')!.textContent!, /reader.indexing.state.reusable.*Embedding A/)
    assert.doesNotMatch(container.querySelector('li')!.textContent!, /reader.indexing.reason.ready/)
  })
})

test('a saved unfinished index can be continued after restart and offline inspection hides work commands', async () => {
  await withPanel(async ({ container, render }) => {
    const optionsForPanel = options()
    const id = 'c'.repeat(64)
    let starts = 0, rebuilds = 0
    const row = { id, model: 'Saved model', fromPage: 1, toPage: 8,
      policy: { indexScanPages: true, indexImageDescriptions: false }, state: 'incomplete' as const, reason: 'incomplete' as const }
    const control: ReaderIndexingControl = { enabled: true, disabled: false, label: 'reader.indexing.start', statusLabel: 'reader.indexing.start',
      onStart() { starts++ }, onRebuild() { rebuilds++ }, cache: { identity: 'doc', revision: 'online',
        async inspect() { return { indexes: [row], currentKey: id } }, async remove() { throw Error('unused') } } }
    await render(panelsWithIndex({ ...optionsForPanel, indexing: control }).index)
    const primary = container.querySelector<HTMLButtonElement>('.dsh-pdf-index-primary-action')!
    assert.equal(primary.textContent, 'reader.indexing.resume')
    assert.equal(starts, 0)
    await act(async () => primary.click())
    assert.equal(starts, 1)
    await render(panelsWithIndex({ ...optionsForPanel, indexing: { ...control, taskState: 'ready', cache: { ...control.cache!, revision: 'damaged',
      async inspect() { return { indexes: [{ ...row, state: 'damaged', reason: 'damaged' }], currentKey: id } } } } }).index)
    assert.equal(primary.textContent, 'reader.indexing.rebuild')
    assert.equal(rebuilds, 0)
    await act(async () => primary.click())
    assert.equal(rebuilds, 1)
    assert.equal(starts, 1)
    await render(panelsWithIndex({ ...optionsForPanel, indexing: { ...control, cache: { ...control.cache!, revision: 'offline',
      async inspect() { return { indexes: [{ ...row, state: 'unavailable', reason: 'engine-unavailable' }],
        currentKey: id, unavailableReason: 'engine-unavailable' } } } } }).index)
    assert.equal(container.querySelector('.dsh-pdf-index-primary-action'), null)
    assert.match(container.textContent!, /reader.indexing.reason.engine-unavailable/)
    assert.ok(container.querySelector('li button[aria-label="reader.indexing.delete"]'))
  })
})

test('inventory failures preserve a retry path and hiding the PDF aborts its pending deletion', async () => {
  await withPanel(async ({ container, render }) => {
    let reads = 0, removes = 0, pending!: AbortSignal, finish!: () => void
    const row = { id: 'd'.repeat(64), model: 'Saved model', fromPage: 2, toPage: 2,
      policy: { indexScanPages: false, indexImageDescriptions: false }, state: 'reusable' as const, reason: 'ready' as const }
    const control: ReaderIndexingControl = { enabled: true, disabled: false, label: '', statusLabel: '',
      onStart() { assert.fail('checking an index must not start work') },
      cache: { identity: 'doc', revision: '1',
        async inspect() { if (++reads === 1) throw new Error('unreadable'); return { indexes: [row] } },
        async remove(_id, signal) {
          if (++removes === 1) throw new Error('disk unavailable')
          pending = signal
          await new Promise<void>(resolve => { finish = resolve })
          return { indexes: [] }
        },
      } }
    const panel = (activeSection: ReaderSidebarPanelsOptions['activeSection']) =>
      panelsWithIndex({ ...options(), activeSection, indexing: control }).index
    const click = async (selector: string) => act(async () => { container.querySelector<HTMLButtonElement>(selector)!.click() })
    await render(panel('index'))
    assert.match(container.querySelector('[role="alert"]')!.textContent!, /inspectFailed/)
    await click('.dsh-pdf-index-inventory-heading button')
    assert.match(container.querySelector('li')!.textContent!, /Saved model.*Page 2/)
    await click('li > button')
    await click('li [role="group"] button:last-child')
    assert.match(container.querySelector('[role="alert"]')!.textContent!, /deleteFailed/)
    assert.ok(container.querySelector('li'))
    await click('li > button')
    await click('li [role="group"] button:last-child')
    assert.equal(pending.aborted, false)
    await render(panel(null))
    assert.equal(pending.aborted, true)
    await act(async () => { finish() })
    await render(panel('index'))
    assert.equal(reads, 3)
    assert.equal(container.querySelector('[role="alert"]'), null)
    assert.equal(container.querySelectorAll('li').length, 1)
  })
})
