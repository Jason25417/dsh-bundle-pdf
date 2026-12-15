import { DocumentIndexPanel } from '../../../../../src/surfaces/client/indexing/DocumentIndexPanel.js'
import { useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { createPdfIndexingApi } from '../../../../../src/surfaces/client/adapters/remote/indexing.js'
import type { PdfConnection } from '../../../../../src/surfaces/client/adapters/remote/pdf-api.js'
import type { PdfDocumentIndexPolicy, PdfIndexingSnapshot, PdfIndexingTask } from '../../../../../src/contracts/indexing.js'
import { createTranslationRegistry } from '../../../../../src/engines/translation/sdk/index.js'
import { readerSidebarPanels } from '../../../../../src/surfaces/client/viewer/components/ReaderSidebarPanels.js'
import { ReaderToolbar, type ReaderToolbarActions, type ReaderToolbarState } from '../../../../../src/surfaces/client/viewer/components/ReaderToolbar.js'
import { ReadingSidebar } from '../../../../../src/surfaces/client/viewer/components/ReadingSidebar.js'
import { useReaderIndexing } from '../../../../../src/surfaces/client/viewer/controllers/use-reader-indexing.js'
import { useReaderSearch } from '../../../../../src/surfaces/client/viewer/controllers/use-reader-search.js'
import { NativeDocument } from '../../../../../src/surfaces/client/viewer/rendering/document.js'
import { readerLocales } from '../../../../../src/surfaces/client/viewer/locales.js'
import type { WorkspaceSnapshot } from '../../../../../src/shared/contracts.js'

interface Waiter { sessionId: string; resolve(value: unknown): void; abort(): void }
const lifetime = new AbortController()
const hosts = new Map<string, PdfIndexingSnapshot>()
const waiters = new Set<Waiter>()
const calls: Array<{ action: string; sessionId: string; documentId: string }> = []
const diagnosticCalls: Array<{ action: string; sessionId: string; documentId: string; occurrence: number }> = []
const errors: string[] = []
let revision = 0
const locale = document.documentElement.lang === 'zh' ? readerLocales.zh : readerLocales.en
const pageCount = Number(document.getElementById('indexing-root')!.dataset.pageCount)
const t = (key: string) => locale[key] ?? key
const accepted = new Map<string, PdfDocumentIndexPolicy>()
const defaults: PdfDocumentIndexPolicy = { indexScanPages: true, indexImageDescriptions: false }
let globallyEnabled = true

function host(sessionId: string): PdfIndexingSnapshot {
  let value = hosts.get(sessionId)
  if (!value) {
    value = { revision: String(++revision), enabled: globallyEnabled, tasks: [],
      documents: (sessionId === 'session-a' ? ['alpha', 'gamma'] : ['beta']).map(documentId => ({
        documentId, revision: 0, policy: { ...defaults }, enabled: globallyEnabled,
      })) }
    hosts.set(sessionId, value)
  }
  return value
}
function respond(value: PdfIndexingSnapshot) { return { ok: true, value: structuredClone(value) } }
function changed(sessionId: string, value: Omit<PdfIndexingSnapshot, 'revision'>) {
  const snapshot = { ...host(sessionId), ...value, revision: String(++revision) }
  hosts.set(sessionId, snapshot)
  for (const waiter of [...waiters]) if (waiter.sessionId === sessionId) waiter.resolve(respond(snapshot))
}
const connection: PdfConnection = { rpc: { async call(_path, method, raw, signal) {
  if (method === 'pdf.indexing.diagnostics') {
    const input = raw as { action: string; sessionId: string; documentId: string; occurrence: number }
    diagnosticCalls.push({ ...input })
    return { ok: true, value: { directory: '/test-home/logs/dsh-plugin-pdf/desktop', canOpen: true,
      report: JSON.stringify({ diagnosticId: `fixture-index-${input.occurrence}`, sessionId: input.sessionId,
        documentId: input.documentId, occurrence: input.occurrence }) } }
  }
  if (method !== 'pdf.indexing') throw new Error(`Unexpected fixture RPC: ${method}`)
  const input = raw as { action: string; sessionId: string; documentId: string; revision?: string | number; policy?: PdfDocumentIndexPolicy }
  const current = host(input.sessionId)
  if (input.action === 'inspect') {
    const policy = accepted.get(input.documentId)
    const selected = current.documents!.find(document => document.documentId === input.documentId)!.policy
    const matches = !!policy && selected.indexScanPages === policy.indexScanPages
      && selected.indexImageDescriptions === policy.indexImageDescriptions
    const id = 'a'.repeat(64)
    return respond({ ...current, inventory: { currentKey: matches ? id : 'b'.repeat(64),
      indexes: policy ? [{ id, policy, fromPage: 1, toPage: pageCount, model: 'mlx-community/Qwen3-Embedding-0.6B-8bit',
        state: matches ? 'reusable' : 'incompatible', reason: matches ? 'ready' : 'content-settings-changed' }] : [] } })
  }
  if (input.action === 'status') {
    if (input.revision !== current.revision) return respond(current)
    return new Promise((resolve, reject) => {
      const cleanup = () => { waiters.delete(waiter); signal?.removeEventListener('abort', waiter.abort) }
      const waiter: Waiter = { sessionId: input.sessionId,
        resolve(value) { cleanup(); resolve(value) },
        abort() { cleanup(); reject(signal?.reason ?? new DOMException('Cancelled', 'AbortError')) } }
      waiters.add(waiter)
      signal?.addEventListener('abort', waiter.abort, { once: true })
      if (signal?.aborted) waiter.abort()
    })
  }
  calls.push({ action: input.action, sessionId: input.sessionId, documentId: input.documentId })
  if (input.action === 'configure' || input.action === 'defaults') {
    const settings = current.documents!.find(value => value.documentId === input.documentId)!
    if (input.revision !== settings.revision) return { ok: false, error: { code: 'pdf/index-settings-conflict', message: 'Index settings changed.' } }
    const policy = input.action === 'defaults' ? { ...defaults } : input.policy!
    const next = { ...settings, revision: settings.revision + 1, policy }
    changed(input.sessionId, { ...current, documents: current.documents!.map(value => value.documentId === input.documentId ? next : value) })
    return respond(host(input.sessionId))
  }
  const previous = current.tasks.find(task => task.documentId === input.documentId)
  const task: PdfIndexingTask = {
    documentId: input.documentId, title: `${input.documentId}.pdf`,
    occurrence: input.action === 'cancel' ? previous?.occurrence ?? 1 : (previous?.occurrence ?? 0) + 1,
    state: input.action === 'cancel' ? 'cancelled' : 'running',
    ...(input.action === 'cancel' || input.action === 'resume' ? previous?.progress ? { progress: {
      ...previous.progress, ...(input.action === 'resume' ? { phase: 'restoring' as const } : {}),
    } } : {}
      : { progress: { indexedPages: 1, totalPages: 3, embeddedChunks: 0, totalChunks: 3, phase: 'extracting' as const } }),
  }
  changed(input.sessionId, { enabled: current.enabled, tasks: [task], documents: current.documents })
  return respond(host(input.sessionId))
} } }
const api = createPdfIndexingApi(connection, lifetime.signal)
const translationRegistry = createTranslationRegistry({ timeoutMs: 1000, maxInputCharacters: 8192, maxOutputCharacters: 32768 })
const state: ReaderToolbarState = {
  hasDocument: true, canPromptExplanation: false, explanationActive: false, explanationSending: false,
  screenshotActive: false, screenshotPreparing: false, busy: false, editable: false, ocrBusy: false,
  ocrAvailability: null, dirty: false, canUndo: false, canRedo: false, conflict: false, colorPending: false,
  saveAsPicking: false, hasUnappliedAnnotation: false, canGoBack: false, navigating: false,
  history: { revision: 0, positions: [] }, fit: 'width', zoom: 1,
}
const actions: ReaderToolbarActions = {
  onOpenMenu() {}, onToggleExplanation() {}, onScreenshot() {}, onNote() {}, onOcr() {},
  onReload() {}, onSaveAs() {}, onDiscard() {}, onUndo() {}, onRedo() {}, onSave() {},
  onBack() {}, onBackTo() {}, onZoom() {},
}

function View({ name, sessionId, documentId }: { name: string; sessionId: string; documentId: string }) {
  const menu = useRef<HTMLDetailsElement>(null)
  const indexing = useReaderIndexing({ api, sessionId, documentId, signal: lifetime.signal, t,
    onError(error) { errors.push(String(error)) } })
  const snapshot = { id: documentId, contentVersion: 'fixture-v1', document: { pageCount, pages: [], annotations: [] },
    reader: { bytesHash: 'fixture-hash' } } as WorkspaceSnapshot
  const pdf = useRef<NativeDocument | undefined>(undefined)
  pdf.current ??= new NativeDocument(snapshot, sessionId, {
    async outline() { return [] }, async destination(_session, _id, _reader, value) { return value },
    async links() { return [] }, async text() { return { lang: null, styles: {}, items: [] } },
    async tile() { throw new Error('Indexing controls fixture does not render native PDF tiles') },
  })
  const searchLifetime = useRef({})
  const search = useReaderSearch({ document: pdf.current, snapshot, lifetime: searchLifetime.current,
    pages: [], ocrPages: new Map(), tabSignal: lifetime.signal,
    onError(error) { errors.push(String(error)) } })
  const panels = readerSidebarPanels({ snapshot, pdf: pdf.current, annotations: [], clearAnnotation() {}, selectAnnotation() {},
    jump() {}, ocrTranscript: null, search, indexPanel: indexing.control && <DocumentIndexPanel control={indexing.control} active t={t} />,
    translation: { selection: null, async translate() { throw new Error('Translation is outside this fixture') },
      begin() {}, beginOcr() { return false }, close() {}, reset() {} }, translationRegistry, translationEngine: 'none', t })
  return <div className="dsh-pdf-reader" data-reader-view={name} style={{ height: '100%', width: '100%' }}>
    <div className="dsh-pdf-body">
      <ReaderToolbar menuRef={menu} state={state} actions={actions} statuses={indexing.statuses} t={t} />
      <div className="dsh-pdf-content"><div className="dsh-pdf-scroll"><p>Shared PDF index controls</p></div></div>
      <ReadingSidebar activeSection="index" expanded onSectionChange={() => {}} onExpandedChange={() => {}}
        panels={{ search: panels.search, index: panels.index }} pdf={pdf.current} currentPage={1} pageInput="1" navigating={false}
        onPageInputChange={() => {}} onPageInputSubmit={() => {}} onPageInputReset={() => {}} onNavigatePage={() => {}}
        onStepPage={() => {}} onNavigateDestination={() => {}} t={t} />
    </div>
  </div>
}

createRoot(document.getElementById('indexing-root')!).render(<>
  <div data-view-shell="first" style={{ height: '100%' }}><View name="first" sessionId="session-a" documentId="alpha" /></div>
  <div data-view-shell="mirror" style={{ height: '100%', display: 'none' }}><View name="mirror" sessionId="session-a" documentId="alpha" /></div>
  <div data-view-shell="other-document" style={{ height: '100%', display: 'none' }}><View name="other-document" sessionId="session-a" documentId="gamma" /></div>
  <div data-view-shell="other-session" style={{ height: '100%', display: 'none' }}><View name="other-session" sessionId="session-b" documentId="beta" /></div>
</>)

Object.assign(window, { __pdfIndexingFixture: {
  calls: () => structuredClone(calls), diagnosticCalls: () => structuredClone(diagnosticCalls),
  errors: () => [...errors], revision: () => api.getSnapshot('session-a').revision,
  show(name: string) { for (const element of document.querySelectorAll<HTMLElement>('[data-view-shell]')) element.style.display = element.dataset.viewShell === name ? '' : 'none' },
  publish(state: PdfIndexingTask['state'], sessionId = 'session-a', documentId = 'alpha') {
    const value = host(sessionId), current = value.tasks.find(task => task.documentId === documentId)
    if (state === 'ready') accepted.set(documentId, { ...value.documents!.find(item => item.documentId === documentId)!.policy })
    changed(sessionId, { enabled: value.enabled, tasks: [{ documentId, title: `${documentId}.pdf`,
      occurrence: current?.occurrence ?? 1, state, ...(current?.progress ? { progress: current.progress } : {}),
      ...(state === 'failed' ? { failureCode: 'fixture/unavailable' } : {}) }],
      documents: value.documents })
  },
  republish() { const value = host('session-a'); changed('session-a', value) },
  disable() {
    globallyEnabled = false
    for (const [sessionId, value] of hosts) changed(sessionId, { enabled: false, tasks: [], documents: value.documents?.map(settings => ({
      ...settings, revision: settings.revision + 1, enabled: false,
    })) })
  },
} })
