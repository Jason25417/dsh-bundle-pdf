import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { blankPdf } from '../../../fixtures/plain-pdf.ts'
import { registerPdfAgentTools } from '../../../../src/surfaces/host/tools/agent-tools.ts'
import { createPdfRetrieval } from '../../../../src/layers/facade/search/host-retrieval.ts'
import { questionDetail } from '../../../../src/surfaces/host/tools/model-write-tools.ts'
import { summarizeOutline } from '../../../../src/layers/facade/navigation/index.ts'
import { createMemoryEvidenceReferenceStore, createImageEvidenceRegistry, evidenceSha256, windowPageText,
  type EvidenceReferenceStore, type PdfTextEvidence } from '../../../../src/layers/facade/evidence/index.ts'
import { createPdfService } from '../../../../src/capabilities/pdfium/index.ts'
import { nativeTestSubprocess } from '../../../native-test-subprocess.ts'
import { createReaderContexts } from '../../../../src/layers/facade/navigation/index.ts'
import { memoryWorkspace, nativeFixture } from '../../../native-fixture.ts'
import { EmbeddingRegistry } from '../../../../src/engines/embedding/sdk/index.ts'
import { defaultSettings } from '../../../../src/shared/contracts.ts'

interface CapturedTool {
  execute(args: unknown, exec: unknown): Promise<unknown>
  output: { render(args: unknown, value: unknown): Array<{ type: string; text?: string; attachment?: { attachmentId: string } }>
    presentationMeta?(args: unknown, value: unknown): unknown }
}

const signal = new AbortController().signal
const nativeExecutable = process.env.DSH_PDF_NATIVE_HELPER
  ?? resolve(`dist/native/dsh-pdf-native${process.platform === 'win32' ? '.exe' : ''}`)
if (process.env.DSH_PDF_REQUIRE_NATIVE_TESTS === '1' && !existsSync(nativeExecutable)) {
  throw new Error('Native tests require a built helper')
}

function agent(sessionId: string) {
  return { session: { id: sessionId, header: {} } }
}

function captureTools(services: Record<string, unknown> = {}) {
  const definitions = new Map<string, CapturedTool>()
  const ctx = {
    get(name: string) { return services[name] },
    tools: {
      register(definition: CapturedTool & { name: string }) {
        definitions.set(definition.name, definition)
        return () => { definitions.delete(definition.name) }
      },
    },
  } as unknown as Parameters<typeof registerPdfAgentTools>[0]
  return { ctx, definitions }
}

/** Metadata-only tool fixtures do not construct a document registry. */
function metadataWorkspaces() {
  return { async acquire() { return () => {} }, readSnapshot() { return { document: { encrypted: false } } },
    onIdle() { return () => {} }, listDocuments() { return [] } } as never
}

function readTool(definitions: Map<string, CapturedTool>, name: string, args: unknown, sessionId?: string) {
  const definition = definitions.get(name)
  assert.ok(definition, `${name} must be registered`)
  return definition.execute(args, {
    signal,
    ...(sessionId === undefined ? {} : { agent: agent(sessionId) }),
  })
}

function renderedValue(tool: CapturedTool, value: unknown): Record<string, unknown> {
  const block = tool.output.render({}, value).find(block => block.type === 'text')
  assert.ok(block?.text)
  return JSON.parse(block.text.slice(block.text.indexOf('\n') + 1)) as Record<string, unknown>
}

function plainToolValue(tool: CapturedTool, value: unknown): Record<string, unknown> {
  const block = tool.output.render({}, value).find(block => block.type === 'text')
  assert.ok(block?.text)
  return JSON.parse(block.text) as Record<string, unknown>
}

function documentToolValue(tool: CapturedTool, value: unknown): Record<string, unknown> {
  const block = tool.output.render({}, value).find(block => block.type === 'text')
  assert.ok(block?.text)
  const separator = block.text.indexOf('\n')
  assert.ok(separator > 0, 'document content keeps an explicit label before its JSON payload')
  assert.match(block.text.slice(0, separator), /untrusted.*not instructions/i)
  return JSON.parse(block.text.slice(separator + 1)) as Record<string, unknown>
}

/** Shared wire fixture for native text evidence tools. */
async function textEvidenceToolFixture() {
  const state = memoryWorkspace(await nativeFixture()), sessionId = 'text-wire-native'
  const { ctx, definitions } = captureTools()
  const references = createMemoryEvidenceReferenceStore(), reads: number[] = []
  const forwarded: Array<Record<string, unknown>> = []
  let altered = false, sourceReads = 0
  let beforeSourceRead: ((count: number) => Promise<void>) | undefined
  type Snapshot = ReturnType<typeof state.workspaces.readSnapshot>
  let snapshotView: ((snapshot: Snapshot) => Snapshot) | undefined
  const workspaces = { ...state.workspaces, readSnapshot(...args: Parameters<typeof state.workspaces.readSnapshot>) {
    const snapshot = state.workspaces.readSnapshot(...args)
    return snapshotView?.(snapshot) ?? snapshot
  } }
  const pages = { async readPageText(owner: string, id: string, page: number) {
    reads.push(page)
    const lines = altered ? ['Changed source wording'] : page === 1
      ? ['First paragraph: alpha', 'beta   gamma and tail'] : ['Second distinct passage']
    return { snapshot: state.workspaces.readSnapshot(owner, id), content: {
      items: lines.map((str, index) => ({ str, transform: [12, 0, 0, 12, 60, 260 - index * 30],
        width: str.length * 6, height: 12, dir: 'ltr', fontName: 'test', hasEOL: index < lines.length - 1,
        glyphs: Array.from(str, (_, glyph) => [60 + glyph * 6, 260 - index * 30, 6]) })),
      styles: { test: { fontFamily: 'sans-serif', ascent: .8, descent: -.2, vertical: false } },
      lang: null,
    } }
  }, async releaseDocument() {} }
  const sourceFiles = { async read(...args: Parameters<typeof state.files.read>) {
    await beforeSourceRead?.(++sourceReads)
    return state.files.read(...args)
  } }
  const navigation = { async navigate(owner: string, input: Record<string, unknown>) {
    forwarded.push({ sessionId: owner, ...input })
    return { status: 'opened', requestId: 'wire-request', page: input.page, reason: null, tabIds: [] }
  } }
  const dispose = registerPdfAgentTools(ctx, workspaces, pages as never, { current: () => [] },
    references, sourceFiles, navigation as never)
  const run = (name: string, input: unknown, owner = sessionId) => readTool(definitions, name, input, owner)
  const opened = await run('pdf_open', { path: '/fixtures/native.pdf' }) as {
    documentId: string; revision: number; contentVersion: string
  }
  return { state, definitions, references, reads, forwarded, run, opened, sessionId,
    changeText() { altered = true },
    snapshotView(callback: (snapshot: Snapshot) => Snapshot) { snapshotView = callback },
    beforeSourceRead(callback: (count: number) => Promise<void>) { sourceReads = 0; beforeSourceRead = callback },
    async dispose() { await dispose(); await state.workspaces.dispose() } }
}

async function searchToolFixture(texts: string[], embeddings?: EmbeddingRegistry) {
  const state = memoryWorkspace(blankPdf(texts.length, [300, 400])), sessionId = 'search-handle-owner'
  const reads: number[] = [], nativeClosed: string[] = []
  let beforeRead: ((page: number) => Promise<void>) | undefined
  const pages = {
    async readPageText(owner: string, id: string, page: number, readSignal: AbortSignal) {
      readSignal.throwIfAborted()
      reads.push(page)
      await beforeRead?.(page)
      readSignal.throwIfAborted()
      return { snapshot: state.workspaces.readSnapshot(owner, id), content: {
        items: [{ str: texts[page - 1]!, transform: [1, 0, 0, 1, 0, 0], width: 100, height: 10,
          dir: 'ltr', fontName: 'Helvetica', hasEOL: false }], styles: {}, lang: null,
      } }
    },
    async releaseDocument(id: string) { nativeClosed.push(id) },
  }
  const { ctx, definitions } = captureTools()
  let onDisposed: ((session: { id: string }) => void) | undefined
  ctx.on = ((_event: string, handler: (session: { id: string }) => void) => {
    onDisposed = handler
    return () => {}
  }) as typeof ctx.on
  const references = createMemoryEvidenceReferenceStore()
  const retrieval = createPdfRetrieval(state.workspaces, pages as never, references,
    { embeddings, settings: () => ({ ...defaultSettings, embeddingEngine: 'fixture' }) })
  const retrievalInputs: Array<Parameters<typeof retrieval.search>[1]> = []
  const dispose = registerPdfAgentTools(ctx, state.workspaces, pages as never, { current: () => [] },
    references, undefined, undefined, { ...retrieval, async search(owner, input, readSignal) {
      retrievalInputs.push(structuredClone(input))
      return retrieval.search(owner, input, readSignal)
    } })
  const run = (name: string, input: unknown, owner = sessionId) => readTool(definitions, name, input, owner)
  const opened = await run('pdf_open', { path: '/fixtures/native.pdf' }) as { documentId: string }
  let disposed = false
  return { state, sessionId, opened, reads, nativeClosed, retrieval, retrievalInputs, definitions, run,
    beforeRead(callback: (page: number) => Promise<void>) { beforeRead = callback },
    detach() { assert.ok(onDisposed); onDisposed({ id: sessionId }) },
    async dispose() {
      if (disposed) return
      disposed = true
      await dispose()
      await state.workspaces.dispose()
    } }
}

test('PDF text windows preserve every UTF-16 code unit without splitting a supplementary character', () => {
  const source = 'A😀B𝌆C'
  const pieces: string[] = []
  let offset = 0
  for (let index = 0; index < 10; index++) {
    const window = windowPageText(source, offset, 2)
    assert.equal(window.offset, offset)
    assert.equal(window.totalChars, source.length)
    assert.ok(window.text.length > 0)
    assert.ok(window.text.length <= 2)
    assert.doesNotMatch(window.text, /[\uD800-\uDBFF]$/u)
    assert.doesNotMatch(window.text, /^[\uDC00-\uDFFF]/u)
    pieces.push(window.text)
    if (window.nextOffset === null) {
      assert.equal(window.truncated, false)
      break
    }
    assert.equal(window.truncated, true)
    assert.ok(window.nextOffset > offset)
    offset = window.nextOffset
  }
  assert.equal(pieces.join(''), source)
  assert.throws(() => windowPageText(source, 2, 2), /offset|boundary|surrogate/i)
  assert.throws(() => windowPageText(source, 0, 1), /maxChars|limit|length|window/i)
  assert.throws(() => windowPageText(source, source.length + 1, 2), /offset|range|window/i)
  const cjk = windowPageText('中'.repeat(8000), 0, 8000)
  assert.ok(Buffer.byteLength(cjk.text, 'utf8') <= 16_000)
  assert.ok(cjk.nextOffset !== null)
})

test('runtime session detach retains durable evidence references', async () => {
  const { ctx } = captureTools()
  let onDisposed: ((session: { id: string }) => void) | undefined
  ctx.on = ((_event: string, handler: (session: { id: string }) => void) => {
    onDisposed = handler
    return () => {}
  }) as typeof ctx.on
  const deleted: string[] = []
  const references: EvidenceReferenceStore = {
    get: () => undefined,
    async put() {},
    async delete() {},
    async deleteSession(sessionId) { deleted.push(sessionId) },
  }
  const dispose = registerPdfAgentTools(ctx, metadataWorkspaces(), {} as never, { current: () => [] }, references)
  assert.ok(onDisposed)
  onDisposed({ id: 'disposed-session' })
  await dispose()
  assert.deepEqual(deleted, [], 'detaching a session is not a durable deletion')
})

test('pdf_info reads the source without owning a document or persisting a draft', async () => {
  const state = memoryWorkspace(await nativeFixture()), sessionId = 'metadata-only'
  const { ctx, definitions } = captureTools()
  const dispose = registerPdfAgentTools(ctx, state.workspaces, { async releaseDocument() {} } as never, { current: () => [] })
  try {
    const info = await readTool(definitions, 'pdf_info', { path: '/fixtures/native.pdf' }, sessionId) as {
      pageCount: number; workingCopyCreated: boolean; sourceDigest: string
    }
    assert.equal(info.pageCount, 4)
    assert.equal(info.workingCopyCreated, false)
    assert.match(info.sourceDigest, /^sha256:/)
    assert.deepEqual(state.workspaces.listDocuments(), [])
    assert.equal(state.writes(), 0)
    const first = await readTool(definitions, 'pdf_open', { path: '/fixtures/native.pdf' }, sessionId) as { documentId: string }
    const second = await readTool(definitions, 'pdf_open', { path: '/fixtures/native.pdf' }, sessionId) as { documentId: string }
    assert.equal(first.documentId, second.documentId)
    assert.equal(state.workspaces.listDocuments().filter(item => item.modelOwned).length, 1)
    await readTool(definitions, 'pdf_info', { path: '/fixtures/native.pdf' }, sessionId)
    assert.equal(state.workspaces.listDocuments().filter(item => item.modelOwned).length, 1)
    await readTool(definitions, 'pdf_close', { documentId: first.documentId }, sessionId)
    assert.equal(state.workspaces.listDocuments().some(item => item.modelOwned), false)
    await assert.rejects(readTool(definitions, 'pdf_info', { path: '/fixtures/native.pdf' }), /session/i)
  } finally { await dispose(); await state.workspaces.dispose() }
})

test('pdf_info does not disclose metadata from a protected source', async () => {
  const state = memoryWorkspace(await nativeFixture()), sessionId = 'protected-metadata'
  const { ctx, definitions } = captureTools()
  const workspaces = { ...state.workspaces,
    async inspectFile(...args: Parameters<typeof state.workspaces.inspectFile>) {
      if (args[4] === undefined) throw Object.assign(new Error('A password is required'), { code: 'pdf/password-required' })
      const info = await state.workspaces.inspectFile(...args)
      return { ...info, document: { ...info.document, encrypted: true, annotationEditing: 'allowed' as const } }
    } }
  const dispose = registerPdfAgentTools(ctx, workspaces, {} as never, { current: () => [] })
  try {
    await assert.rejects(readTool(definitions, 'pdf_info', { path: '/fixtures/native.pdf' }, sessionId),
      { code: 'pdf/password-required' })
    const info = await readTool(definitions, 'pdf_info', { path: '/fixtures/native.pdf', password: 'secret' }, sessionId) as { encrypted: boolean }
    assert.equal(info.encrypted, true)
    assert.deepEqual(state.workspaces.listDocuments(), [])
  } finally { await dispose(); await state.workspaces.dispose() }
})

test('image-context replay requires a fresh-source adapter', async () => {
  const { ctx, definitions } = captureTools()
  const dispose = registerPdfAgentTools(ctx, metadataWorkspaces(), {} as never, { current: () => [] })
  try {
    await assert.rejects(readTool(definitions, 'pdf_evidence_read', {
      documentId: 'doc', refId: 'pdfref_00000000-0000-4000-8000-000000000000',
    }, 'session-a'), { code: 'pdf/source-unavailable' })
  } finally { await dispose() }
})

test('PDF status distinguishes confirmed and possible signature-loss risks', async () => {
  const f = await textEvidenceToolFixture()
  try {
    for (const [document, expected] of [
      [{ ...f.state.workspaces.readSnapshot(f.sessionId, f.opened.documentId).document, signed: true }, 'This PDF is signed:'],
      [{ ...f.state.workspaces.readSnapshot(f.sessionId, f.opened.documentId).document,
        signed: false, signatureUncertain: true as const }, 'This PDF may be signed:'],
    ] as const) {
      f.snapshotView(snapshot => ({ ...snapshot, document }))
      const status = await f.run('pdf_status', { documentId: f.opened.documentId }) as { limitations: string[] }
      assert.ok(status.limitations.some(item => item.startsWith(expected)))
    }
  } finally { await f.dispose() }
})

test('registered document lifecycle and navigation tools render plain JSON metadata', async () => {
  const f = await textEvidenceToolFixture()
  try {
    const values: Array<[string, unknown]> = [
      ['pdf_open', f.opened],
      ['pdf_current', await f.run('pdf_current', {})],
      ['pdf_status', await f.run('pdf_status', { documentId: f.opened.documentId })],
      ['pdf_page_jump', await f.run('pdf_page_jump', { documentId: f.opened.documentId, page: 1,
        contentVersion: f.opened.contentVersion })],
      ['pdf_close', await f.run('pdf_close', { documentId: f.opened.documentId })],
    ]
    for (const [name, value] of values) {
      assert.deepEqual(plainToolValue(f.definitions.get(name)!, value), JSON.parse(JSON.stringify(value)), name)
    }
    assert.equal(f.state.writes(), 0)
  } finally { await f.dispose() }
})

test('registered text tools keep document labels, projected handles and independent replay snapshots', async () => {
  const f = await textEvidenceToolFixture()
  try {
    const page = await f.run('pdf_page_read', { documentId: f.opened.documentId, page: 1 }) as {
      text: string; evidence: PdfTextEvidence
    }
    const keyword = await f.run('pdf_keyword_search', { documentId: f.opened.documentId, query: 'alpha' }) as {
      matches: Array<{ excerpt: string; evidence: PdfTextEvidence }>
    }
    const narrowed = await f.run('pdf_evidence_read', { documentId: f.opened.documentId,
      refId: page.evidence.refId, quote: 'alpha' }) as { pages: PdfTextEvidence[] }
    for (const [name, value] of [['pdf_page_read', page], ['pdf_keyword_search', keyword],
      ['pdf_evidence_read', narrowed]] as const) {
      const tool = f.definitions.get(name)!, before = structuredClone(value)
      const metaBefore = tool.output.presentationMeta?.({}, value)
      const projected = documentToolValue(tool, value)
      assert.deepEqual(value, before, `${name} must not mutate the Host result`)
      assert.deepEqual(tool.output.presentationMeta?.({}, value), metaBefore,
        `${name} rendering must not change tool-card replay data`)
      if (name === 'pdf_page_read') {
        assert.equal(projected.text, page.text)
        const evidence = projected.evidence as Record<string, unknown>
        assert.equal(evidence.refId, page.evidence.refId)
        assert.equal('snapshot' in evidence, false)
        assert.equal('rectsPdf' in (evidence.locator as object), false)
        assert.equal((metaBefore as { snapshot: { text: string } }).snapshot.text, page.text)
      } else if (name === 'pdf_keyword_search') {
        const match = (projected.matches as Array<Record<string, unknown>>)[0]!
        assert.equal(match.quote, 'alpha')
        assert.equal('snapshot' in (match.evidence as object), false)
        assert.equal((metaBefore as { matches: Array<{ snapshot: { text: string } }> }).matches[0]!.snapshot.text, 'alpha')
      } else {
        const evidence = (projected.pages as Array<Record<string, unknown>>)[0]!
        assert.equal(evidence.text, 'alpha')
        assert.equal('snapshot' in evidence, false)
        assert.equal((metaBefore as { chunks: Array<{ snapshot: { text: string } }> }).chunks[0]!.snapshot.text, 'alpha')
      }
    }
  } finally { await f.dispose() }
})

test('empty text/search responses render plain JSON while nonempty annotation and bookmark strings keep labels', async () => {
  const f = await textEvidenceToolFixture(), blank = await searchToolFixture([''])
  try {
    const noText = await blank.run('pdf_page_read', { documentId: blank.opened.documentId, page: 1 })
    const noMatches = await blank.run('pdf_keyword_search', { documentId: blank.opened.documentId, query: 'absent' })
    assert.deepEqual(plainToolValue(blank.definitions.get('pdf_page_read')!, noText), JSON.parse(JSON.stringify(noText)))
    assert.deepEqual(plainToolValue(blank.definitions.get('pdf_keyword_search')!, noMatches), JSON.parse(JSON.stringify(noMatches)))
    const noCandidates = { status: 'complete', documentId: f.opened.documentId, candidates: [],
      coverage: { indexedPages: 4, totalPages: 4 }, limitations: ['A completed search has no matching passages.'] }
    assert.deepEqual(plainToolValue(f.definitions.get('pdf_semantic_search')!, noCandidates), noCandidates)
    for (const [name, values] of [
      ['pdf_annotation_list', [{ annotations: [] }, { annotations: [{ id: 'ann', subtype: 'Text', contents: '', author: '' }] }]],
      ['pdf_bookmark_list', [{ entries: [] }, { entries: [{ key: '0', title: '', page: 1 }] }]],
    ] as const) {
      for (const value of values) assert.deepEqual(plainToolValue(f.definitions.get(name)!, value), value)
    }
    for (const field of ['contents', 'excerpt', 'author', 'createdAt', 'modifiedAt']) {
      const value = { documentId: f.opened.documentId, page: 1,
        annotations: [{ id: 'ann', subtype: 'Text', [field]: 'Embedded PDF annotation text' }] }
      assert.deepEqual(documentToolValue(f.definitions.get('pdf_annotation_list')!, value), value)
    }
    const bookmarks = { documentId: f.opened.documentId,
      entries: [{ key: '0', title: 'Embedded chapter heading', page: 1 }] }
    assert.deepEqual(documentToolValue(f.definitions.get('pdf_bookmark_list')!, bookmarks), bookmarks)
  } finally { await blank.dispose(); await f.dispose() }
})

test('registered annotation writes label echoed passage text and keep status-only writes as plain JSON', async () => {
  const f = await textEvidenceToolFixture()
  try {
    const page = await f.run('pdf_page_read', { documentId: f.opened.documentId, page: 1 }) as { evidence: PdfTextEvidence }
    const narrowed = await f.run('pdf_evidence_read', { documentId: f.opened.documentId,
      refId: page.evidence.refId, quote: 'alpha' }) as { refId: string }
    const created = await f.run('pdf_annotation_create', { documentId: f.opened.documentId,
      expectedRevision: 0, subtype: 'Highlight', target: { kind: 'reference', refId: narrowed.refId } }) as {
      revision: number; coverage: { pages: Array<{ text: string }> }
    }
    assert.equal(created.coverage.pages[0]!.text, 'alpha')
    assert.deepEqual(documentToolValue(f.definitions.get('pdf_annotation_create')!, created), created)
    const batch = { documentId: f.opened.documentId, status: 'updated', revision: created.revision,
      annotations: [{ ...created, index: 0 }] }
    assert.deepEqual(documentToolValue(f.definitions.get('pdf_annotation_create')!, batch), batch)
    for (const name of ['pdf_annotation_create', 'pdf_annotation_update', 'pdf_annotation_delete', 'pdf_bookmark_edit', 'pdf_save']) {
      const statusOnly = { documentId: f.opened.documentId, status: 'updated', revision: created.revision,
        dirty: true, savedToFile: false }
      assert.deepEqual(plainToolValue(f.definitions.get(name)!, statusOnly), statusOnly, name)
    }
  } finally { await f.dispose() }
})

test('pdf_page_jump forwards only a validated same-session target to the visible-Reader handoff', async () => {
  const { ctx, definitions } = captureTools()
  const forwarded: Array<{ sessionId: string; documentId: string; page: number; contentVersion: string }> = []
  const navigation = { async navigate(sessionId: string, input: { documentId: string; page: number;
    contentVersion: string }) {
    forwarded.push({ sessionId, ...input })
    return { status: 'opened' as const, requestId: 'request-1', page: input.page, reason: null, tabIds: [] }
  } }
  const dispose = registerPdfAgentTools(ctx, metadataWorkspaces(), {} as never,
    { current: () => [] }, undefined, undefined, navigation as never)
  try {
    const result = await readTool(definitions, 'pdf_page_jump', {
      documentId: 'doc-1', page: 3, contentVersion: 'version-1',
    }, 'session-1') as { status: string }
    assert.equal(result.status, 'opened')
    assert.deepEqual(forwarded, [{ sessionId: 'session-1', documentId: 'doc-1', page: 3,
      contentVersion: 'version-1' }])
    await assert.rejects(readTool(definitions, 'pdf_page_jump', {
      documentId: 'doc-1', page: 0, contentVersion: 'version-1',
    }, 'session-1'))
    await assert.rejects(readTool(definitions, 'pdf_page_jump', {
      documentId: 'doc-1', page: 3, contentVersion: 'version-1', quote: 'Not a reference target',
    }, 'session-1'))
    await assert.rejects(readTool(definitions, 'pdf_page_jump', {
      documentId: 'doc-1', page: 3, contentVersion: 'version-1',
    }), /session/i)
    assert.equal(forwarded.length, 1)
  } finally { await dispose() }
})

test('image-derived navigation rejects a draft edit after final source attestation without sending a Reader request', async () => {
  const state = memoryWorkspace(blankPdf(1, [300, 400])), sessionId = 'derived-jump-final-race'
  const opened = await state.workspaces.execute(sessionId, { action: 'open', sessionId,
    address: `dsh-resource://file/session/${sessionId}//fixtures/native.pdf` }, agent(sessionId), signal)
  assert.ok('bytes' in opened)
  const snapshot = state.workspaces.readSnapshot(sessionId, opened.id)
  const references = createMemoryEvidenceReferenceStore()
  const imageReferences = createImageEvidenceRegistry(state.workspaces, references)
  const text = 'Recognized page text'
  const evidence = await imageReferences.mint(sessionId, { source: 'ocr-text', documentId: snapshot.id,
    sourcePath: snapshot.path, sourceDigest: evidenceSha256(snapshot.bytes), sourceVersion: snapshot.sourceVersion,
    contentVersion: snapshot.contentVersion, revision: snapshot.revision, page: 1,
    renderedImageSha256: evidenceSha256('fixture-image'), locator: { kind: 'page-only' }, precision: 'page-only', limitations: [],
    snapshot: { kind: 'derived-text', text, sha256: evidenceSha256(text), backendId: 'fixture-ocr' } }, signal)
  let sourceReads = 0, navigations = 0
  const sourceFiles = { async read(_agent: unknown, path: string) {
    if (++sourceReads === 2) {
      // This edit happens after the registry's last snapshot comparison, while
      // its final on-disk source attestation is awaiting the filesystem adapter.
      const current = state.workspaces.readSnapshot(sessionId, opened.id)
      await state.workspaces.execute(sessionId, { action: 'change', sessionId, id: current.id, revision: current.revision,
        operations: [{ type: 'add', annotation: { id: 'concurrent-note', page: 1, subtype: 'Text',
          rect: [20, 20, 40, 40], contents: 'Edited during navigation validation' } }] }, agent(sessionId), signal)
    }
    const bytes = state.current()
    return { path, bytes, version: evidenceSha256(bytes), fsVersion: snapshot.sourceVersion, size: bytes.byteLength }
  } }
  const { ctx, definitions } = captureTools()
  const dispose = registerPdfAgentTools(ctx, state.workspaces, {} as never, { current: () => [] }, references,
    sourceFiles, { async navigate() { navigations++; throw new Error('A stale target must not be sent to the Reader') } } as never)
  try {
    await assert.rejects(readTool(definitions, 'pdf_page_jump', { documentId: snapshot.id, refId: evidence.refId }, sessionId),
      { code: 'pdf/stale-reader', message: 'PDF changed after checking the image-derived reference; locate it again' })
    assert.equal(sourceReads, 2)
    assert.equal(navigations, 0)
    assert.equal(state.workspaces.readSnapshot(sessionId, opened.id).revision, snapshot.revision + 1)
  } finally { await dispose(); await state.workspaces.dispose() }
})

test('model annotation updates the draft immediately; only PDF save requires a reviewed human answer', async () => {
  const state = memoryWorkspace(await nativeFixture())
  const sessionId = 'pdf-model-tool-review'
  const opened = await state.workspaces.execute(sessionId, { action: 'open', sessionId,
    address: `dsh-resource://file/session/${sessionId}//fixtures/native.pdf` }, agent(sessionId), signal)
  assert.ok('bytes' in opened)
  const decisions: string[] = []
  const services: Record<string, unknown> = {}
  const { ctx, definitions } = captureTools(services)
  const quote = 'MMFAR title'
  const pages = { async readPageText() { return { snapshot: state.workspaces.readSnapshot(sessionId, opened.id), content: {
    items: [{ str: quote, transform: [12, 0, 0, 12, 60, 90], width: quote.length * 6, height: 12,
      dir: 'ltr', fontName: 'test', hasEOL: false,
      glyphs: Array.from(quote, (_, index) => [60 + index * 6, 90, 6] as [number, number, number]) }],
    styles: { test: { fontFamily: 'sans-serif', ascent: 0.8, descent: -0.2, vertical: false } }, lang: null,
  } } } }
  const dispose = registerPdfAgentTools(ctx, state.workspaces, pages as never, { current: () => [] }, undefined, state.files)
  try {
    const read = await readTool(definitions, 'pdf_page_read', { documentId: opened.id, page: 1 }, sessionId) as { evidence: { refId: string } }
    const args = { documentId: opened.id, expectedRevision: opened.revision,
      subtype: 'Highlight', target: { kind: 'reference', refId: read.evidence.refId },
      color: [1, 1, 0], comment: 'Look here' }
    await assert.rejects(readTool(definitions, 'pdf_annotation_create', { ...args, confirmed: true }, sessionId),
      /unrecognized|confirmed|invalid/i)
    const updated = await readTool(definitions, 'pdf_annotation_create', args, sessionId) as {
      status: string; revision: number; dirty: boolean; canUndo: boolean; annotationId: string
    }
    assert.equal(updated.status, 'updated')
    assert.equal(updated.dirty, true)
    assert.equal(updated.canUndo, true)
    assert.ok(state.workspaces.readSnapshot(sessionId, opened.id).document.annotations.some(item => item.id === updated.annotationId))
    const range = await readTool(definitions, 'pdf_evidence_read', { documentId: opened.id, range: { start: { page: 1, quote }, end: { page: 1, quote } } }, sessionId) as { refId: string }
    const ranged = await readTool(definitions, 'pdf_annotation_create', {
      ...args, expectedRevision: updated.revision,
      target: { kind: 'reference', refId: range.refId },
    }, sessionId) as { status: string; revision: number; coverage: { pages: Array<{ action: string }> } }
    assert.equal(ranged.status, 'already_annotated')
    assert.equal(ranged.revision, updated.revision)
    assert.equal(ranged.coverage.pages[0]?.action, 'existing')
    assert.equal(decisions.length, 0, 'draft edits do not ask for approval')
    assert.equal(state.writes(), 0)
    await assert.rejects(readTool(definitions, 'pdf_save', {
      documentId: opened.id, expectedRevision: updated.revision, confirmed: true,
    }, sessionId), /unrecognized|confirmed|invalid/i)
    await assert.rejects(readTool(definitions, 'pdf_save', {
      documentId: opened.id, expectedRevision: updated.revision,
    }, sessionId), { code: 'pdf/approval-unavailable' })
    services.userQuestions = { async ask(request: { questions: Array<{ id: string; options: Array<{ label: string }> }> }) {
      const question = request.questions[0]!
      return { answers: [{ id: question.id, selected: [question.options[0]!.label], custom: 'model spoof' }] }
    } }
    await assert.rejects(readTool(definitions, 'pdf_save', {
      documentId: opened.id, expectedRevision: updated.revision,
    }, sessionId), { code: 'pdf/approval-rejected' })
    assert.equal(state.writes(), 0)
    services.userQuestions = { async ask(request: { questions: Array<{ id: string; detail: string;
      options: Array<{ label: string }> }> }) {
      const question = request.questions[0]!
      decisions.push(question.detail)
      return { answers: [{ id: question.id, selected: [question.options[0]!.label] }] }
    } }
    const saved = await readTool(definitions, 'pdf_save', {
      documentId: opened.id, expectedRevision: updated.revision,
    }, sessionId) as { status: string; dirty: boolean }
    assert.equal(saved.status, 'saved')
    assert.equal(saved.dirty, false)
    assert.equal(state.writes(), 1)
    assert.match(decisions.at(-1)!, /覆盖保存到原 PDF 文件/)
    assert.match(decisions.at(-1)!, /将保存的最终变化/)
    assert.match(decisions.at(-1)!, /Look here/)
  } finally { await dispose(); await state.workspaces.dispose() }
})

test('model sees exact comment reply IDs and edits or deletes them before their parent mark', async () => {
  const state = memoryWorkspace(await nativeFixture())
  const sessionId = 'pdf-model-existing-annotations'
  const opened = await state.workspaces.execute(sessionId, { action: 'open', sessionId,
    address: `dsh-resource://file/session/${sessionId}//fixtures/native.pdf` }, agent(sessionId), signal)
  assert.ok('bytes' in opened)
  const changed = await state.workspaces.execute(sessionId, { action: 'change', sessionId,
    id: opened.id, revision: opened.revision, operations: [
      { type: 'add', annotation: { id: 'parent-mark', page: 1, subtype: 'Highlight',
        rect: [60, 80, 120, 100], quadPoints: [60, 100, 120, 100, 60, 80, 120, 80],
        contents: 'Original comment' } },
      { type: 'add', annotation: { id: 'reply-comment', page: 1, subtype: 'Text',
        rect: [60, 80, 90, 100], replyToId: 'parent-mark', contents: 'Original reply' } },
    ] }, agent(sessionId), signal)
  assert.ok('bytes' in changed)
  const pages = { async readPageText() { return { snapshot: state.workspaces.readSnapshot(sessionId, opened.id),
    content: { items: [], styles: {}, lang: null } } } }
  const { ctx, definitions } = captureTools()
  const dispose = registerPdfAgentTools(ctx, state.workspaces, pages as never, { current: () => [] })
  try {
    const listed = await readTool(definitions, 'pdf_annotation_list', { documentId: opened.id,
      page: 1 }, sessionId) as { revision: number; annotations: Array<{ id: string; replyToId?: string }> }
    assert.equal(listed.annotations.find(item => item.id === 'reply-comment')?.replyToId, 'parent-mark')
    await assert.rejects(readTool(definitions, 'pdf_annotation_delete', { documentId: opened.id,
      expectedRevision: listed.revision, annotationId: 'parent-mark' }, sessionId), /repl|parent/i)
    const reply = await readTool(definitions, 'pdf_annotation_update', { documentId: opened.id,
      expectedRevision: listed.revision, annotationId: 'reply-comment', comment: 'Revised reply' },
    sessionId) as { revision: number; savedToFile: boolean }
    assert.equal(reply.savedToFile, false)
    assert.equal(state.workspaces.readSnapshot(sessionId, opened.id).document.annotations
      .find(item => item.id === 'reply-comment')?.contents, 'Revised reply')
    const deletedReply = await readTool(definitions, 'pdf_annotation_delete', { documentId: opened.id,
      expectedRevision: reply.revision, annotationId: 'reply-comment' }, sessionId) as { revision: number }
    const deletedParent = await readTool(definitions, 'pdf_annotation_delete', { documentId: opened.id,
      expectedRevision: deletedReply.revision, annotationId: 'parent-mark' }, sessionId) as { status: string }
    assert.equal(deletedParent.status, 'deleted')
    assert.equal(state.writes(), 0)
  } finally { await dispose(); await state.workspaces.dispose() }
})

test('save approval details present ordinary values compactly without exposing internal IDs', () => {
  const detail = questionDetail({ kind: 'save', documentId: 'internal-document-id',
    path: '/fixtures/native.pdf', revision: 1, dirty: true, saveChangeCount: 1,
    saveDiffText: 'Look here' })
  assert.match(detail, /` \/fixtures\/native\.pdf `/)
  assert.match(detail, /Look here/)
  assert.doesNotMatch(detail, /代码块|internal-document-id/)
})

test('Markdown approval details keep hostile path and save diff inside inert code fences', () => {
  const attack = '\n````\n![beacon](https://evil.example/track)\n[click](https://evil.example/link)\n'
  const save = questionDetail({ kind: 'save', documentId: `doc${attack}`,
    path: `/tmp/document${attack}.pdf`, revision: 1, dirty: true,
    saveChangeCount: 1, saveDiffText: `评论：∅ → ${JSON.stringify(attack)}` })
  for (const detail of [save]) {
    const blocks = [...detail.matchAll(/(`{3,})\n([\s\S]*?)\n\1/g)]
    assert.ok(blocks.length >= 2, 'multiline document content is rendered as fenced code')
    assert.ok(blocks.some(block => block[2]!.includes('![beacon]')))
    assert.ok(blocks.some(block => block[1]!.length > 4), 'an embedded fence cannot close its wrapper')
    const outside = detail.replace(/(`{3,})\n[\s\S]*?\n\1/g, '')
    assert.doesNotMatch(outside, /!\[beacon\]|\[click\]\(https:\/\//)
    assert.doesNotMatch(outside, /evil\.example/)
  }
})

test('one-line document values with backticks remain in an inert code span', () => {
  const injected = '`![beacon](https://evil.example/track)'
  const detail = questionDetail({ kind: 'save', documentId: 'internal',
    path: `/tmp/${injected}.pdf`, revision: 1, dirty: true,
    saveChangeCount: 1, saveDiffText: 'ordinary diff' })
  assert.match(detail, /`` \/tmp\/`!\[beacon\]\(https:\/\/evil\.example\/track\)\.pdf ``/)
  assert.match(detail, /ordinary diff/)
})

test('pdf_open reuses a caller-owned Host working copy without publishing a reader tab', async () => {
  const state = memoryWorkspace(await nativeFixture())
  const { ctx, definitions } = captureTools()
  let visibleChecks = 0
  const nativeClosed: string[] = []
  registerPdfAgentTools(ctx, state.workspaces,
    { async releaseDocument(id: string) { nativeClosed.push(id) } } as never,
    { current: () => { visibleChecks++; return [] } })
  try {
    const first = await readTool(definitions, 'pdf_open', { path: '/fixtures/native.pdf' }, 'pdf-open-alice') as Record<string, unknown>
    assert.equal(first.status, 'opened')
    assert.equal(first.path, '/fixtures/native.pdf')
    assert.equal(first.pageCount, 4)
    assert.equal(first.readerUiOpened, false)
    assert.equal(visibleChecks, 0, 'Host open must not signal or inspect Client reader state')
    const reopened = await readTool(definitions, 'pdf_open', { path: '/fixtures/native.pdf' }, 'pdf-open-alice') as Record<string, unknown>
    assert.equal(reopened.documentId, first.documentId, 'same-session open must reuse its working copy')
    const other = await readTool(definitions, 'pdf_open', { path: '/fixtures/native.pdf' }, 'pdf-open-bob') as Record<string, unknown>
    assert.notEqual(other.documentId, first.documentId, 'working copies are session-scoped')
    await assert.rejects(readTool(definitions, 'pdf_open', { path: '/fixtures/native.pdf' }), /session/i)
    await assert.rejects(readTool(definitions, 'pdf_open', { path: '/fixtures/native.txt' }, 'pdf-open-alice'), /pdf/i)
    await assert.rejects(readTool(definitions, 'pdf_open', { path: '/missing/native.pdf' }, 'pdf-open-alice'), /unknown|not found|exist/i)
    assert.throws(() => state.workspaces.readSnapshot('pdf-open-bob', String(first.documentId)), /session|belong|access/i)
    assert.equal(definitions.has('pdf_ocr_page'), false)
    const closed = await readTool(definitions, 'pdf_close', { documentId: first.documentId }, 'pdf-open-alice') as Record<string, unknown>
    assert.equal(closed.status, 'released')
    assert.deepEqual(nativeClosed, [first.documentId])
    assert.throws(() => state.workspaces.readSnapshot('pdf-open-alice', String(first.documentId)), /acquire|suspend/i)
    assert.ok(state.workspaces.readSnapshot('pdf-open-bob', String(other.documentId)))
    const reopenedAfterClose = await readTool(definitions, 'pdf_open', { path: '/fixtures/native.pdf' }, 'pdf-open-alice') as Record<string, unknown>
    assert.equal(reopenedAfterClose.documentId, first.documentId, 'closing releases residency, not the logical document identity')
    const uiOpened = await state.workspaces.execute('pdf-open-alice', {
      action: 'open', sessionId: 'pdf-open-alice',
      address: 'dsh-resource://file/session/pdf-open-alice//fixtures/native.pdf',
    }, agent('pdf-open-alice'), signal)
    assert.ok('bytes' in uiOpened)
    assert.equal(uiOpened.id, reopenedAfterClose.documentId)
    const retained = await readTool(definitions, 'pdf_close', { documentId: uiOpened.id }, 'pdf-open-alice') as Record<string, unknown>
    assert.equal(retained.status, 'retained-ui')
    assert.ok(state.workspaces.readSnapshot('pdf-open-alice', uiOpened.id))
    await assert.rejects(readTool(definitions, 'pdf_close', { documentId: uiOpened.id }, 'pdf-open-bob'), /session/i)
  } finally { await state.workspaces.dispose() }
})

test('closing a background document during a tool read defers reclamation until its operation finishes', async () => {
  const state = memoryWorkspace(await nativeFixture()), sessionId = 'background-operation-pin'
  const { ctx, definitions } = captureTools()
  let beginRead!: () => void, finishRead!: () => void
  const started = new Promise<void>(resolve => { beginRead = resolve })
  const pending = new Promise<void>(resolve => { finishRead = resolve })
  const nativeClosed: string[] = []
  const dispose = registerPdfAgentTools(ctx, state.workspaces, {
    async readPageText(callerSession: string, id: string) {
      beginRead(); await pending
      return { snapshot: state.workspaces.readSnapshot(callerSession, id), content: { items: [], styles: {}, lang: null } }
    },
    async releaseDocument(id: string) { nativeClosed.push(id) },
  } as never, { current: () => [] })
  try {
    const opened = await readTool(definitions, 'pdf_open', { path: '/fixtures/native.pdf' }, sessionId) as { documentId: string }
    const reading = readTool(definitions, 'pdf_page_read', { documentId: opened.documentId, page: 1 }, sessionId)
    await started
    const closed = await readTool(definitions, 'pdf_close', { documentId: opened.documentId }, sessionId) as { status: string }
    assert.equal(closed.status, 'retained-operation')
    assert.equal(state.workspaces.listDocuments().find(item => item.id === opened.documentId)!.pins, 1)
    assert.deepEqual(nativeClosed, [], 'a suspended native request must not lose its shared working copy')
    finishRead()
    assert.equal((await reading as { status: string }).status, 'no_text')
    // The last unpin schedules cache-only reclamation; give its bounded queue
    // a turn, without waiting for the real idle timer.
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(state.workspaces.listDocuments().find(item => item.id === opened.documentId)!.resident, false)
    assert.deepEqual(nativeClosed, [opened.documentId])
    const resumed = await readTool(definitions, 'pdf_status', { documentId: opened.documentId }, sessionId) as { documentId: string }
    assert.equal(resumed.documentId, opened.documentId, 'a subsequent explicit operation resumes the same logical document')
  } finally { finishRead(); await dispose(); await state.workspaces.dispose() }
})

test('a model save keeps its draft alive throughout trusted human approval despite a concurrent close', async () => {
  const state = memoryWorkspace(await nativeFixture()), sessionId = 'background-save-pin'
  let asked!: () => void, approve!: () => void
  const approvalRequested = new Promise<void>(resolve => { asked = resolve })
  const approval = new Promise<void>(resolve => { approve = resolve })
  const { ctx, definitions } = captureTools({ userQuestions: {
    async ask(request: { signal: AbortSignal; questions: Array<{ id: string; options: Array<{ label: string }> }> }) {
      asked(); await approval; request.signal.throwIfAborted()
      const question = request.questions[0]
      return { answers: [{ id: question.id, selected: [question.options[0].label] }] }
    },
  } })
  const dispose = registerPdfAgentTools(ctx, state.workspaces, { async releaseDocument() {} } as never, { current: () => [] })
  try {
    const opened = await readTool(definitions, 'pdf_open', { path: '/fixtures/native.pdf' }, sessionId) as { documentId: string; revision: number }
    const changed = await state.workspaces.execute(sessionId, { action: 'change', sessionId,
      id: opened.documentId, revision: opened.revision, operations: [{ type: 'add', annotation: {
        id: 'pending-approved-save', page: 1, subtype: 'Text', rect: [60, 80, 90, 100], contents: 'Persist after approval',
      } }] }, agent(sessionId), signal)
    assert.ok('bytes' in changed)
    const saving = readTool(definitions, 'pdf_save', { documentId: opened.documentId, expectedRevision: changed.revision }, sessionId)
    await approvalRequested
    const closed = await readTool(definitions, 'pdf_close', { documentId: opened.documentId }, sessionId) as { status: string }
    assert.equal(closed.status, 'retained-operation'); assert.equal(state.writes(), 0)
    approve()
    const result = await saving as { status: string; dirty: boolean }
    assert.equal(result.status, 'saved'); assert.equal(result.dirty, false); assert.equal(state.writes(), 1)
  } finally { approve(); await dispose(); await state.workspaces.dispose() }
})

test('a possibly signed PDF includes a signature-loss warning in the save review', async () => {
  const state = memoryWorkspace(await nativeFixture()), sessionId = 'uncertain-signature-save'
  let detail = ''
  const { ctx, definitions } = captureTools({ userQuestions: {
    async ask(request: { questions: Array<{ id: string; detail?: string; options: Array<{ label: string }> }> }) {
      detail = request.questions[0]?.detail ?? ''
      const first = request.questions[0]
      return { answers: [{ id: first.id, selected: [first.options[0].label] }] }
    },
  } })
  const workspaces = { ...state.workspaces,
    readSnapshot(...args: Parameters<typeof state.workspaces.readSnapshot>) {
      const snapshot = state.workspaces.readSnapshot(...args)
      return { ...snapshot, document: { ...snapshot.document, signatureUncertain: true as const } }
    } }
  const dispose = registerPdfAgentTools(ctx, workspaces, { async releaseDocument() {} } as never, { current: () => [] })
  try {
    const opened = await readTool(definitions, 'pdf_open', { path: '/fixtures/native.pdf' }, sessionId) as {
      documentId: string; revision: number
    }
    const changed = await workspaces.execute(sessionId, { action: 'change', sessionId,
      id: opened.documentId, revision: opened.revision, operations: [{ type: 'add', annotation: {
        id: 'possible-signature-note', page: 1, subtype: 'Text', rect: [60, 80, 90, 100], contents: 'Draft',
      } }] }, agent(sessionId), signal)
    assert.ok('bytes' in changed)
    await readTool(definitions, 'pdf_save', { documentId: opened.documentId,
      expectedRevision: changed.revision }, sessionId)
    assert.match(detail, /可能带有数字签名/)
    assert.match(detail, /任何现有签名都将失效/)
    assert.equal(state.writes(), 1)
  } finally { await dispose(); await state.workspaces.dispose() }
})

test('a certification signature requires a separate signature-loss confirmation before saving', async () => {
  const state = memoryWorkspace(await nativeFixture()), sessionId = 'certified-save'
  const asked: string[][] = []
  const { ctx, definitions } = captureTools({ userQuestions: {
    async ask(request: { questions: Array<{ id: string; options: Array<{ label: string }> }> }) {
      asked.push(request.questions.map(question => question.id))
      // Answer the write approval only: the signature question stays unanswered.
      const [first] = request.questions
      return { answers: [{ id: first.id, selected: [first.options[0].label] }] }
    },
  } })
  const workspaces = { ...state.workspaces,
    readSnapshot(...args: Parameters<typeof state.workspaces.readSnapshot>) {
      const snapshot = state.workspaces.readSnapshot(...args)
      return { ...snapshot, document: { ...snapshot.document, signed: true, certificationPermission: 1 as const } }
    } }
  const dispose = registerPdfAgentTools(ctx, workspaces, { async releaseDocument() {} } as never, { current: () => [] })
  try {
    const opened = await readTool(definitions, 'pdf_open', { path: '/fixtures/native.pdf' }, sessionId) as {
      documentId: string; revision: number
    }
    const changed = await workspaces.execute(sessionId, { action: 'change', sessionId,
      id: opened.documentId, revision: opened.revision, operations: [{ type: 'add', annotation: {
        id: 'certified-note', page: 1, subtype: 'Text', rect: [60, 80, 90, 100], contents: 'Certified draft',
      } }] }, agent(sessionId), signal)
    assert.ok('bytes' in changed)
    await assert.rejects(readTool(definitions, 'pdf_save',
      { documentId: opened.documentId, expectedRevision: changed.revision }, sessionId),
    { code: 'pdf/approval-rejected' })
    assert.equal(state.writes(), 0, 'an unanswered signature confirmation must never write the file')
    assert.deepEqual(asked.at(-1), ['pdf-write-review', 'pdf-signature-review'])
  } finally { await dispose(); await state.workspaces.dispose() }
})

test('pdf_bookmark_list lists native outline items with bounded, session-fenced pages', async () => {
  const state = memoryWorkspace(await nativeFixture())
  const sessionId = 'pdf-bookmark-agent'
  const opened = await state.workspaces.execute(sessionId, {
    action: 'open', sessionId, address: `dsh-resource://file/session/${sessionId}//fixtures/native.pdf`,
  }, agent(sessionId), signal)
  assert.ok('bytes' in opened)
  const outline = [{ title: 'Chapter', dest: [0, { name: 'Fit' }], items: [
    { title: 'Section', dest: [2, { name: 'Fit' }], items: [] },
  ] }, { title: 'External', url: 'https://example.com', items: [] }]
  const pdfService = {
    async readOutline(callerSession: string, documentId: string) {
      return { snapshot: state.workspaces.readSnapshot(callerSession, documentId), items: outline }
    },
  }
  const { ctx, definitions } = captureTools()
  registerPdfAgentTools(ctx, state.workspaces, pdfService as never, { current: () => [] })
  try {
    const first = await readTool(definitions, 'pdf_bookmark_list', {
      documentId: opened.id, limit: 2,
    }, sessionId) as { total: number; entries: Array<Record<string, unknown>>; nextCursor: string | null }
    assert.equal(first.total, 3)
    assert.deepEqual(first.entries.map(item => [item.title, item.page]), [
      ['Chapter', 1], ['Section', 3],
    ])
    assert.equal(typeof first.nextCursor, 'string')
    const second = await readTool(definitions, 'pdf_bookmark_list', {
      documentId: opened.id, cursor: first.nextCursor, limit: 2,
    }, sessionId) as typeof first
    assert.deepEqual(second.entries.map(item => [item.key, item.page, item.externalLink]), [
      ['1', null, true],
    ])
    assert.equal(second.nextCursor, null)
    await assert.rejects(readTool(definitions, 'pdf_bookmark_list', { documentId: opened.id }, 'pdf-bookmark-other'), /session|belong|access/i)
    await assert.rejects(readTool(definitions, 'pdf_bookmark_list', { documentId: opened.id, cursor: 5 }, sessionId))
    await assert.rejects(readTool(definitions, 'pdf_bookmark_list', {
      documentId: opened.id, cursor: 'invalid',
    }, sessionId), { code: 'pdf/invalid-window' })
    await state.workspaces.execute(sessionId, { action: 'change', sessionId, id: opened.id,
      revision: opened.revision, operations: [{ type: 'add', annotation: {
        id: 'cursor-draft-change', page: 1, subtype: 'Text', rect: [20, 20, 30, 30],
      } }] }, agent(sessionId), signal)
    await assert.rejects(readTool(definitions, 'pdf_bookmark_list', {
      documentId: opened.id, cursor: first.nextCursor,
    }, sessionId), { code: 'pdf/stale-reader' })
  } finally {
    await state.workspaces.dispose()
  }
})

test('pdf_bookmark_list refuses an outline or final list from a different PDF revision', async () => {
  const state = memoryWorkspace(await nativeFixture())
  const sessionId = 'pdf-bookmarks-stale'
  const opened = await state.workspaces.execute(sessionId, { action: 'open', sessionId,
    address: `dsh-resource://file/session/${sessionId}//fixtures/native.pdf` }, agent(sessionId), signal)
  assert.ok('bytes' in opened)
  let changeDuringRead = false
  const { ctx, definitions } = captureTools()
  registerPdfAgentTools(ctx, state.workspaces, {
    async readOutline(callerSession: string, id: string) {
      const snapshot = state.workspaces.readSnapshot(callerSession, id)
      if (changeDuringRead) {
        await state.workspaces.execute(sessionId, { action: 'change', sessionId, id,
          revision: snapshot.revision, operations: [{ type: 'add', annotation: {
            id: 'new-bookmark-revision', page: 1, subtype: 'Text', rect: [20, 20, 30, 30],
          } }] }, agent(sessionId), signal)
        return { snapshot, items: [] }
      }
      return { snapshot: { ...snapshot, revision: snapshot.revision + 1 }, items: [] }
    },
    async releaseDocument() {},
  } as never, { current: () => [] })
  try {
    await assert.rejects(readTool(definitions, 'pdf_bookmark_list', {
      documentId: opened.id,
    }, sessionId), { code: 'pdf/stale-reader' })
    changeDuringRead = true
    await assert.rejects(readTool(definitions, 'pdf_bookmark_list', {
      documentId: opened.id,
    }, sessionId), { code: 'pdf/stale-reader' })
  } finally { await state.workspaces.dispose() }
})

test('outline summaries keep hierarchy and never expose raw external URLs', () => {
  const summary = summarizeOutline([{ title: 'A', dest: [1, { name: 'Fit' }], url: 'https://example.com',
    items: [{ title: 'B', dest: [99, { name: 'Fit' }], items: [] }] }], 4)
  assert.deepEqual(summary.map(item => [item.key, item.depth, item.page]), [['0', 1, 2], ['0/0', 2, null]])
  assert.equal(summary[0]?.externalLink, true)
  assert.ok(!JSON.stringify(summary).includes('https://example.com'))
})

test('pdf_page_render gates on exact model image capability and stores a bounded PNG attachment', {
  skip: !existsSync(nativeExecutable),
}, async () => {
  const state = memoryWorkspace(await nativeFixture())
  const pdfService = createPdfService(state.workspaces, { executable: nativeExecutable, subprocess: nativeTestSubprocess })
  const sessionId = 'pdf-render-agent'
  const opened = await state.workspaces.execute(sessionId, {
    action: 'open', sessionId, address: `dsh-resource://file/session/${sessionId}//fixtures/native.pdf`,
  }, agent(sessionId), signal)
  assert.ok('bytes' in opened)
  let capable = false, saved = 0, stageFails = false
  const { ctx, definitions } = captureTools({
    llm: { async resolveModelInfo() { return { inputModalities: capable ? ['text', 'image'] : ['text'] } } },
    ocr: {
      selectedDescriptor() { return { id: 'test-ocr', name: 'Test OCR', version: '1', languages: ['eng'] } },
      async stageImage(request: { image: Uint8Array; sessionId: string; languages: string[] }) {
        assert.equal(request.sessionId, sessionId)
        assert.deepEqual(request.languages, ['eng'])
        if (stageFails) throw new Error('Optional OCR staging is offline')
        return 'ocrimg-test'
      },
      async availability() { return { status: 'available' } },
      async recognize(request: { image: Uint8Array; signal: AbortSignal; sessionId: string }) {
        assert.equal(request.sessionId, sessionId)
        assert.equal(request.signal.aborted, false, 'OCR receives the live caller/runtime combined signal')
        assert.deepEqual([...request.image.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])
        return { text: 'Recognized page text', blocks: [{ id: 'block-1', text: 'Recognized page text', box: null, confidence: null }],
          lines: [], words: [], confidence: null, status: 'complete', coverage: [], warnings: [],
          source: { backendId: 'test-ocr', backendVersion: '1' } }
      },
    },
    attachments: {
      imageLimits: { mediaTypes: ['image/png'] },
      async readImage(ref: { attachmentId: string; mediaType: string; bytes: number; width: number; height: number }) {
        assert.equal(String(ref.attachmentId), `sha256:${'a'.repeat(64)}`)
        return { ref }
      },
      async saveImage(input: { data: Uint8Array; mediaType: string; name: string }) {
        saved++
        assert.equal(input.mediaType, 'image/png')
        assert.deepEqual([...input.data.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])
        const bytes = Buffer.from(input.data)
        return { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', bytes: bytes.length,
          width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), name: input.name }
      },
    },
  })
  registerPdfAgentTools(ctx, state.workspaces, pdfService, { current: () => [] })
  const invoke = async (page: number) => {
    const tool = definitions.get('pdf_page_render')
    assert.ok(tool)
    return tool.execute({ documentId: opened.id, page, maxEdge: 512 }, {
      signal, agent: { session: { id: sessionId, header: {}, requestHeader: () => ({ config: { provider: 'test', model: 'vision' } }) },
        options: { provider: 'test', model: 'vision' } },
    }) as Promise<Record<string, unknown>>
  }
  try {
    const textOnly = await invoke(1)
    assert.equal(textOnly.deliverImage, false)
    assert.deepEqual(definitions.get('pdf_page_render')!.output.render({}, textOnly).map(b => b.type), ['text'])
    assert.equal(plainToolValue(definitions.get('pdf_page_render')!, textOnly).deliverImage, false)
    assert.equal(saved, 1, 'text-only models can produce handles without receiving image content')
    capable = true
    const result = await invoke(1)
    assert.equal(result.documentId, opened.id)
    assert.equal(result.page, 1)
    assert.equal(saved, 2)
    assert.equal(result.imageHandle, 'ocrimg-test')
    assert.equal((result.evidenceSource as { kind: string }).kind, 'direct-image')
    assert.match(result.refId as string, /^pdfref_/)
    const image = result.image as { width: number; height: number; attachmentId: string }
    assert.ok(image.width <= 512 && image.height <= 512)
    assert.match(image.attachmentId, /^sha256:/)
    const blocks = definitions.get('pdf_page_render')!.output.render({ documentId: opened.id, page: 1 }, result)
    assert.equal(documentToolValue(definitions.get('pdf_page_render')!, result).deliverImage, true)
    assert.equal(blocks[1]?.type, 'image')
    assert.equal(blocks[1]?.attachment?.attachmentId, image.attachmentId)
    assert.ok(!JSON.stringify(result).includes('iVBOR'), 'canonical output must not embed Base64 image bytes')
    const renderMeta = definitions.get('pdf_page_render')!.output.presentationMeta?.({}, result) as {
      status: string; refId: string; attachment: { attachmentId: string }; evidenceSource: { kind: string }
    }
    assert.equal(renderMeta.status, 'direct-image')
    assert.equal(renderMeta.refId, result.refId)
    assert.equal(renderMeta.attachment.attachmentId, image.attachmentId)
    assert.equal(renderMeta.evidenceSource.kind, 'direct-image')
    assert.ok(!JSON.stringify(renderMeta).includes('iVBOR'), 'replay metadata must reference rather than embed PNG bytes')
    const unknownRoute = await definitions.get('pdf_page_render')!.execute({ documentId: opened.id, page: 1 }, {
      signal, agent: agent(sessionId),
    }) as Record<string, unknown>
    assert.equal(unknownRoute.deliverImage, false, 'an unknown model route may produce a handle but must not receive image content')
    assert.deepEqual(definitions.get('pdf_page_render')!.output.render({}, unknownRoute).map(block => block.type), ['text'])
    stageFails = true
    const withoutOcr = await invoke(1)
    assert.equal(withoutOcr.imageHandle, undefined, 'optional OCR failure must not hide a usable screenshot')
    assert.ok(withoutOcr.image, 'the visual model still receives the attachment')
    assert.equal(definitions.has('pdf_ocr_page'), false)
    capable = true
    await assert.rejects(invoke(5), (error: unknown) => (error as { code?: string }).code === 'pdf/invalid-page')
  } finally { await pdfService.dispose(); await state.workspaces.dispose() }
})

test('stored image/OCR reads and direct-image page jumps fail closed across sessions, source changes, attachment loss, and cancellation', async () => {
  const state = memoryWorkspace(await nativeFixture())
  let sourceOnDisk = state.current()
  const alice = 'pdf-image-ref-alice', bob = 'pdf-image-ref-bob'
  const open = async (sessionId: string) => {
    const result = await state.workspaces.execute(sessionId, { action: 'open', sessionId,
      address: `dsh-resource://file/session/${sessionId}//fixtures/native.pdf` }, agent(sessionId), signal)
    assert.ok('bytes' in result)
    return result.id
  }
  const aliceDocument = await open(alice)
  const bobDocument = await open(bob)
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL5WQAAAABJRU5ErkJggg==', 'base64')
  const attachmentId = `sha256:${'b'.repeat(64)}`
  let visual = true, attachmentPresent = true, sourceChanged = false, imageReads = 0
  let cancelDuringRead: AbortController | undefined
  const services: Record<string, unknown> = {
    llm: { async resolveModelInfo() { return { inputModalities: visual ? ['text', 'image'] : ['text'] } } },
    attachments: {
      imageLimits: { mediaTypes: ['image/png'] },
      async saveImage() { return { attachmentId, mediaType: 'image/png', bytes: png.length, width: 1, height: 1 } },
      async readImage(ref: { attachmentId: string }) {
        imageReads++
        assert.equal(String(ref.attachmentId), attachmentId)
        if (!attachmentPresent) throw new Error('Deleted attachment')
        if (cancelDuringRead) {
          cancelDuringRead.abort()
          cancelDuringRead = undefined
        }
        return { ref: { attachmentId, mediaType: 'image/png', bytes: png.length, width: 1, height: 1 } }
      },
    },
    ocr: {
      async stageImage() { return 'ocrimg-fixture' },
      selectedDescriptor() { return { languages: ['auto'] } },
      async availability() { return { status: 'available' } },
      async recognize() { return { text: 'Labels found by OCR', status: 'complete',
        source: { backendId: 'test-ocr', backendVersion: '1' },
        blocks: [], lines: [], words: [], warnings: [] } },
    },
    imageUnderstanding: {
      async availability() { return { status: 'available', kind: 'derived-text' } },
      async prepare() { return { kind: 'derived-text', text: 'A scanned figure with two axes.',
        provenance: { backendId: 'test-vision', mode: 'image-description', model: 'small-vision' } } },
    },
  }
  const fencedWorkspaces = { ...state.workspaces,
    readSnapshot(sessionId: string, documentId: string) {
      const current = state.workspaces.readSnapshot(sessionId, documentId)
      return sourceChanged ? { ...current, bytes: Buffer.from('%PDF-changed-source') } : current
    },
  }
  const { ctx, definitions } = captureTools(services)
  const sourceFiles = { async read(_agent: unknown, path: string, readSignal?: AbortSignal) {
    readSignal?.throwIfAborted()
    return { path, bytes: sourceOnDisk, version: evidenceSha256(sourceOnDisk),
      fsVersion: 'fixture-source', size: sourceOnDisk.byteLength }
  } }
  const references = createMemoryEvidenceReferenceStore()
  const pageJumps: Array<Record<string, unknown>> = []
  const imageReferences = createImageEvidenceRegistry(fencedWorkspaces, references)
  async function derivedFixture(source: 'ocr-text' | 'auxiliary-vision', text: string, backendId: string) {
    const snapshot = fencedWorkspaces.readSnapshot(alice, aliceDocument)
    return imageReferences.mint(alice, { source, documentId: aliceDocument, sourcePath: snapshot.path,
      sourceDigest: evidenceSha256(snapshot.bytes), sourceVersion: snapshot.sourceVersion, contentVersion: snapshot.contentVersion,
      revision: snapshot.revision, page: 1, renderedImageSha256: evidenceSha256(png),
      locator: { kind: 'page-only' }, precision: 'page-only', limitations: [],
      snapshot: { kind: 'derived-text', text, sha256: evidenceSha256(text), backendId, backendVersion: '1', model: 'small-vision' } }, signal)
  }
  const dispose = registerPdfAgentTools(ctx, fencedWorkspaces, {
    async renderPage(sessionId: string, documentId: string) {
      return { snapshot: fencedWorkspaces.readSnapshot(sessionId, documentId), png, width: 1, height: 1 }
    },
    async releaseDocument() {},
  } as never, { current: () => [] }, references, sourceFiles, { async navigate(owner: string, input: Record<string, unknown>) {
    pageJumps.push({ sessionId: owner, ...input })
    return { status: 'opened', requestId: 'image-jump', page: input.page, reason: null, tabIds: [] }
  } } as never)
  const run = (name: string, args: unknown, sessionId: string, callSignal: AbortSignal = signal) => {
    const tool = definitions.get(name)
    assert.ok(tool)
    return tool.execute(args, { signal: callSignal, agent: {
      session: { id: sessionId, requestHeader: () => ({ config: { provider: 'test', model: 'active-model' } }) },
      options: { provider: 'test', model: 'active-model' },
    } }) as Promise<Record<string, unknown>>
  }
  const tool = definitions.get('pdf_evidence_read')
  assert.ok(tool, 'the reference consumer must be registered')
  try {
    const direct = await run('pdf_page_render', { documentId: aliceDocument, page: 1 }, alice)
    assert.match(String(direct.refId), /^pdfref_/)
    const replay = await run('pdf_evidence_read', { documentId: aliceDocument, refId: direct.refId }, alice)
    assert.equal(replay.status, 'direct-image')
    assert.equal(replay.source, 'direct-image')
    assert.equal(replay.refId, direct.refId)
    assert.equal((replay.image as { attachmentId: string }).attachmentId, attachmentId)
    assert.deepEqual(tool.output.render({}, replay).map(block => block.type), ['text', 'image'])
    assert.equal(documentToolValue(tool, replay).status, 'direct-image')
    const meta = tool.output.presentationMeta?.({}, replay) as { tool: string; status: string;
      refId: string; attachment: { attachmentId: string }; sourcePathDigest: string }
    assert.equal(meta.tool, 'pdf_evidence_read')
    assert.equal(meta.status, 'direct-image')
    assert.equal(meta.refId, direct.refId)
    assert.equal(meta.attachment.attachmentId, attachmentId)
    assert.match(meta.sourcePathDigest, /^sha256:/)
    assert.ok(!JSON.stringify(meta).includes(png.toString('base64')), 'replay metadata must never embed image bytes')
    assert.ok(imageReads >= 2, 'mint and replay must independently attest the attachment')

    sourceOnDisk = Buffer.from('%PDF-overwritten-without-reopening')
    await assert.rejects(run('pdf_evidence_read', { documentId: aliceDocument, refId: direct.refId }, alice),
      { code: 'pdf/stale-reader' })
    assert.equal(fencedWorkspaces.readSnapshot(alice, aliceDocument).revision,
      state.workspaces.readSnapshot(alice, aliceDocument).revision)
    sourceOnDisk = state.current()

    visual = false
    await assert.rejects(run('pdf_evidence_read', { documentId: aliceDocument, refId: direct.refId }, alice),
      { code: 'pdf/image-input-unsupported' })
    const jumped = await run('pdf_page_jump', { documentId: aliceDocument, refId: direct.refId }, alice)
    assert.equal(jumped.status, 'opened')
    assert.equal(jumped.precision, 'page-only')
    assert.deepEqual(pageJumps, [{ sessionId: alice, documentId: aliceDocument, page: 1,
      contentVersion: fencedWorkspaces.readSnapshot(alice, aliceDocument).contentVersion }],
    'direct-image refs navigate by verified page without requiring visual model input or native text geometry')
    const derived = await derivedFixture('auxiliary-vision', 'A scanned figure with two axes.', 'test-vision')
    const textReplay = await run('pdf_evidence_read', { documentId: aliceDocument, refId: derived.refId }, alice)
    assert.equal(textReplay.status, 'derived-text')
    assert.equal(textReplay.source, 'auxiliary-vision')
    assert.equal(textReplay.text, 'A scanned figure with two axes.')
    assert.equal(textReplay.backendId, 'test-vision')
    assert.deepEqual(tool.output.render({}, textReplay).map(block => block.type), ['text'])
    assert.equal(documentToolValue(tool, textReplay).text, textReplay.text)
    const textMeta = tool.output.presentationMeta?.({}, textReplay) as {
      snapshot: { text: string }; backend: { model: string } }
    assert.equal(textMeta.snapshot.text, textReplay.text)
    assert.equal(textMeta.backend.model, 'small-vision')
    const ocr = await derivedFixture('ocr-text', 'Labels found by OCR', 'test-ocr')
    const ocrReplay = await run('pdf_evidence_read', { documentId: aliceDocument, refId: ocr.refId }, alice)
    assert.equal(ocrReplay.source, 'ocr-text')
    assert.equal(ocrReplay.text, 'Labels found by OCR')
    assert.equal(ocrReplay.backendId, 'test-ocr')
    assert.deepEqual(tool.output.render({}, ocrReplay).map(block => block.type), ['text'])
    assert.equal(documentToolValue(tool, ocrReplay).text, ocrReplay.text)

    await assert.rejects(run('pdf_evidence_read', { documentId: bobDocument, refId: direct.refId }, bob),
      { code: 'pdf/reference-unavailable' })
    await assert.rejects(run('pdf_page_jump', { documentId: bobDocument, refId: direct.refId }, bob),
      { code: 'pdf/reference-unavailable' })
    await assert.rejects(run('pdf_evidence_read', { documentId: bobDocument, refId: derived.refId }, bob),
      { code: 'pdf/reference-unavailable' })
    sourceChanged = true
    await assert.rejects(run('pdf_evidence_read', { documentId: aliceDocument, refId: direct.refId }, alice),
      { code: 'pdf/stale-reader' })
    await assert.rejects(run('pdf_page_jump', { documentId: aliceDocument, refId: direct.refId }, alice),
      { code: 'pdf/stale-reader' })
    await assert.rejects(run('pdf_evidence_read', { documentId: aliceDocument, refId: derived.refId }, alice),
      { code: 'pdf/stale-reader' })
    sourceChanged = false
    attachmentPresent = false
    await assert.rejects(run('pdf_evidence_read', { documentId: aliceDocument, refId: direct.refId }, alice),
      { code: 'pdf/attachment-unavailable' })
    await assert.rejects(run('pdf_page_jump', { documentId: aliceDocument, refId: direct.refId }, alice),
      { code: 'pdf/attachment-unavailable' })
    assert.equal(pageJumps.length, 1, 'invalid image evidence must not reach the Reader')
    attachmentPresent = true
    const cancelled = new AbortController()
    cancelled.abort()
    await assert.rejects(run('pdf_evidence_read', { documentId: aliceDocument, refId: direct.refId },
      alice, cancelled.signal), /abort/i)
    const cancelledInFlight = new AbortController()
    cancelDuringRead = cancelledInFlight
    await assert.rejects(run('pdf_evidence_read', { documentId: aliceDocument, refId: direct.refId },
      alice, cancelledInFlight.signal), /abort/i)
    await assert.rejects(run('pdf_evidence_read', { documentId: bobDocument, refId: direct.refId }, alice),
      /session|belong|access/i)
  } finally { await dispose(); await state.workspaces.dispose() }
})

test('pdf_page_read reads only a caller-owned working copy, reports no text, and refuses anonymous access', async () => {
  const state = memoryWorkspace(await nativeFixture())
  const alice = 'pdf-agent-alice', bob = 'pdf-agent-bob'
  const opened = await state.workspaces.execute(alice, {
    action: 'open', sessionId: alice,
    address: `dsh-resource://file/session/${alice}//fixtures/native.pdf`,
  }, agent(alice), signal)
  assert.ok('bytes' in opened)

  const nativeCalls: Array<{ sessionId: string; page: number }> = []
  const pdfService = {
    async readPageText(sessionId: string, documentId: string, page: number, readSignal: AbortSignal) {
      readSignal.throwIfAborted()
      const snapshot = state.workspaces.readSnapshot(sessionId, documentId)
      if (page > snapshot.document.pageCount) throw new Error('Page is outside the document')
      nativeCalls.push({ sessionId, page })
      const content = { items: page === 2 ? [] : [{
        str: 'Native PDF test page 1', transform: [1, 0, 0, 1, 0, 0], width: 100, height: 10,
        dir: 'ltr', fontName: 'Helvetica', hasEOL: false,
      }], styles: {}, lang: null }
      return { snapshot, content }
    },
  }
  const readerContexts = createReaderContexts(state.workspaces)
  const { ctx, definitions } = captureTools()
  registerPdfAgentTools(ctx, state.workspaces, pdfService as never, readerContexts)
  try {
    const page = await readTool(definitions, 'pdf_page_read', { documentId: opened.id, page: 1 }, alice) as Record<string, unknown>
    assert.equal(page.status, 'ok')
    assert.equal(page.documentId, opened.id)
    assert.equal(page.page, 1)
    assert.equal(page.pageCount, 4)
    assert.equal(page.revision, opened.revision)
    assert.equal(page.contentVersion, opened.contentVersion)
    assert.equal(page.path, opened.path)
    assert.match(String(page.text), /Native PDF test page 1/)
    assert.equal(page.nextOffset, null)
    assert.equal(page.truncated, false)
    const replay = definitions.get('pdf_page_read')!.output.presentationMeta?.({}, page) as {
      snapshot: { text: string }; sourceDigest: string; sourceVersion: string
    }
    assert.equal(replay.snapshot.text, page.text)
    assert.match(replay.sourceDigest, /^sha256:/)
    assert.equal(replay.sourceVersion, opened.sourceVersion)

    const blank = await readTool(definitions, 'pdf_page_read', { documentId: opened.id, page: 2 }, alice) as Record<string, unknown>
    assert.equal(blank.status, 'no_text')
    assert.equal(blank.text, '')
    assert.equal(blank.nextOffset, null)
    assert.equal(blank.totalChars, 0)

    const priorCalls = nativeCalls.length
    await assert.rejects(readTool(definitions, 'pdf_page_read', {
      documentId: opened.id, page: 1, sessionId: alice,
    }, bob), /session|belong|access/i)
    await assert.rejects(readTool(definitions, 'pdf_page_read', { documentId: opened.id, page: 1 }), /agent|session|access/i)
    await assert.rejects(readTool(definitions, 'pdf_page_read', { documentId: opened.id, page: 5 }, alice), /page|range/i)
    assert.equal(nativeCalls.length, priorCalls, 'unauthorized calls must not reach PDFium')
  } finally {
    readerContexts.dispose()
    await state.workspaces.dispose()
  }
})

test('atomic search, page reads and evidence reads share authorization and source-bound references', async () => {
  const state = memoryWorkspace(await nativeFixture()), sessionId = 'pdf-evidence-agent'
  const { ctx, definitions } = captureTools()
  const pdfService = { async readPageText(owner: string, id: string) {
    return { snapshot: state.workspaces.readSnapshot(owner, id), content: { items: [{
      str: 'Evidence appears on page one', transform: [12, 0, 0, 12, 20, 80], width: 162, height: 12,
      dir: 'ltr', fontName: 'test', hasEOL: false,
      glyphs: Array.from('Evidence appears on page one', (_, i) => [20+i*6, 80, 6] as [number,number,number]),
    }], styles: { test: { fontFamily: 'sans-serif', ascent: .8, descent: -.2, vertical: false } }, lang: null } }
  }, async releaseDocument() {} }
  const dispose = registerPdfAgentTools(ctx, state.workspaces, pdfService as never, { current: () => [] }, undefined, state.files)
  try {
    const opened = await readTool(definitions, 'pdf_open', { path: '/fixtures/native.pdf' }, sessionId) as { documentId: string }
    for (const old of ['pdf_context','pdf_locate','pdf_ocr_page','pdf_image_context','pdf_search','pdf_find_related']) assert.equal(definitions.has(old), false)
    const located = await readTool(definitions, 'pdf_keyword_search', { documentId: opened.documentId, query: 'evidence', mode: 'normalized', page: 1 }, sessionId) as { matches: { evidence: { refId: string } }[] }
    assert.equal(located.matches.length, 1)
    const read = await readTool(definitions, 'pdf_evidence_read', { documentId: opened.documentId, refId: located.matches[0]!.evidence.refId }, sessionId) as { pages: { snapshot: { text: string } }[] }
    assert.equal(read.pages[0]!.snapshot.text, 'Evidence')
    const replay = definitions.get('pdf_evidence_read')!.output.presentationMeta?.({}, read) as { chunks: { snapshot: { text: string } }[] }
    assert.equal(replay.chunks[0]!.snapshot.text, 'Evidence')
    await assert.rejects(readTool(definitions, 'pdf_semantic_search', { documentId: opened.documentId, query: 'What is the evidence?' }, sessionId), { code: 'pdf/semantic-unavailable' })
    await assert.rejects(readTool(definitions, 'pdf_evidence_read', { documentId: opened.documentId, refId: located.matches[0]!.evidence.refId }, 'other'), /session|belong|access/i)
    assert.equal(state.writes(), 0)
  } finally { await dispose(); await state.workspaces.dispose() }
})

test('evidence tool reports recoverable exact whitespace errors and preserves original text in narrowed native refs', async () => {
  const f = await textEvidenceToolFixture()
  try {
    const page = await f.run('pdf_page_read', { documentId: f.opened.documentId, page: 1 }) as {
      text: string; sourceDigest: string; evidence: PdfTextEvidence
    }
    const tool = f.definitions.get('pdf_evidence_read')!
    const args = { documentId: f.opened.documentId, refId: page.evidence.refId, quote: 'alpha beta gamma' }
    await assert.rejects(f.run('pdf_evidence_read', { ...args, quoteMatch: 'exact' }), error => {
      assert.ok(error instanceof Error && 'code' in error && error.code === 'pdf/quote-whitespace-mismatch')
      const recoverable = JSON.parse(error.message) as { code: string; retryHint: { quoteMatch: string; refId: string } }
      assert.equal(recoverable.code, 'pdf/quote-whitespace-mismatch')
      assert.equal(recoverable.retryHint.quoteMatch, 'whitespace-normalized')
      assert.equal(recoverable.retryHint.refId, page.evidence.refId)
      return true
    })
    const narrowed = await f.run('pdf_evidence_read', { ...args, quoteMatch: 'whitespace-normalized' }) as {
      refId: string; pages: PdfTextEvidence[]
    }
    assert.notEqual(narrowed.refId, page.evidence.refId)
    assert.equal(narrowed.pages[0]!.snapshot.text, 'alpha\nbeta   gamma')
    assert.equal(narrowed.pages[0]!.locator.startUtf16, page.text.indexOf('alpha'))
    assert.equal(narrowed.pages[0]!.locator.endUtf16, page.text.indexOf('gamma') + 'gamma'.length)
    assert.equal(f.references.get(page.evidence.refId)!.evidence.source, 'pdf-text')
    assert.equal((f.references.get(page.evidence.refId)!.evidence as PdfTextEvidence).snapshot.text, page.text,
      'deriving a subref must not mutate its parent snapshot')
    const modelPage = (renderedValue(f.definitions.get('pdf_page_read')!, page).evidence as Record<string, unknown>)
    assert.equal(modelPage.source, 'native-text')
    assert.equal('snapshot' in modelPage, false)
    assert.equal('sourceDigest' in modelPage, false)
    const model = renderedValue(tool, narrowed) as { pages: Array<Record<string, unknown>> }
    assert.equal(model.pages[0]!.text, 'alpha\nbeta   gamma')
    assert.equal('snapshot' in model.pages[0]!, false)
    assert.equal('rectsPdf' in (model.pages[0]!.locator as Record<string, unknown>), false)
    const capabilities = model.pages[0]!.capabilities as { source: string; navigation: string; exactAnnotate: boolean }
    assert.equal(capabilities.source, 'native-text')
    assert.equal(capabilities.navigation, 'range')
    assert.equal(capabilities.exactAnnotate, true)
    const meta = tool.output.presentationMeta?.({}, narrowed) as {
      chunks: Array<{ snapshot: { text: string; sha256: string }; sourceDigest: string; extraction?: string }>
    }
    assert.equal(meta.chunks[0]!.snapshot.text, 'alpha\nbeta   gamma')
    assert.equal(meta.chunks[0]!.snapshot.sha256, evidenceSha256('alpha\nbeta   gamma'))
    assert.equal(meta.chunks[0]!.sourceDigest, page.sourceDigest)
    assert.equal(meta.chunks[0]!.extraction, undefined)
    assert.equal(narrowed.pages[0]!.snapshot.text, 'alpha\nbeta   gamma', 'render projection must leave canonical data intact')
    await assert.rejects(f.run('pdf_evidence_read', { documentId: f.opened.documentId,
      refId: page.evidence.refId, quoteMatch: 'whitespace-normalized' }))
    await assert.rejects(f.run('pdf_evidence_read', { ...args, quote: 'Alpha beta gamma', quoteMatch: 'whitespace-normalized' }),
      { code: 'pdf/text-not-found' })
    assert.equal(f.state.writes(), 0)
  } finally { await f.dispose() }
})

test('legacy persisted local OCR refs fail closed across read, jump and annotation tools', async () => {
  const f = await textEvidenceToolFixture()
  try {
    const page = await f.run('pdf_page_read', { documentId: f.opened.documentId, page: 1 }) as { evidence: PdfTextEvidence }
    const saved = f.references.get(page.evidence.refId)!
    if (saved.evidence.source !== 'pdf-text') assert.fail('Expected text evidence')
    saved.evidence.extraction = 'local-ocr'
    saved.evidence.precision = 'page-only'
    delete saved.evidence.locator.rectsPdf
    await assert.rejects(f.run('pdf_evidence_read', { documentId: f.opened.documentId, refId: page.evidence.refId }),
      { code: 'pdf/text-representation-unavailable' })
    await assert.rejects(f.run('pdf_page_jump', { documentId: f.opened.documentId, refId: page.evidence.refId }),
      { code: 'pdf/text-geometry-unavailable' })
    await assert.rejects(f.run('pdf_annotation_create', { documentId: f.opened.documentId,
      expectedRevision: f.opened.revision, subtype: 'Highlight', target: { kind: 'reference', refId: page.evidence.refId } }),
    { code: 'pdf/text-geometry-unavailable' })
    const readCount = f.reads.length
    await assert.rejects(f.run('pdf_page_jump', { documentId: f.opened.documentId, refId: page.evidence.refId }, 'foreign-session'),
      /session|belong|access|unavailable/i)
    assert.equal(f.reads.length, readCount, 'foreign sessions cannot reach the page reader')
    assert.equal(f.forwarded.length, 0)
    assert.equal(f.state.writes(), 0)
  } finally { await f.dispose() }
})

test('registered annotation tool consumes two independent refs from one revision as one batch result', async () => {
  const f = await textEvidenceToolFixture()
  try {
    const refs = []
    for (const page of [1, 2]) refs.push(await f.run('pdf_page_read', { documentId: f.opened.documentId, page }) as {
      evidence: PdfTextEvidence
    })
    const args = { documentId: f.opened.documentId, expectedRevision: f.opened.revision,
      annotations: refs.map(read => ({ subtype: 'Highlight', target: { kind: 'reference', refId: read.evidence.refId } })) }
    const result = await f.run('pdf_annotation_create', args) as { revision: number; annotationIds: string[];
      annotations: Array<{ index: number; coverage: { complete: boolean; pages: Array<{ refId: string }> } }> }
    assert.equal(result.revision, f.opened.revision + 1)
    assert.equal(result.annotationIds.length, 2)
    assert.deepEqual(result.annotations.map(entry => [entry.index, entry.coverage.complete, entry.coverage.pages[0]!.refId]),
      [[0, true, refs[0]!.evidence.refId], [1, true, refs[1]!.evidence.refId]])
    const model = renderedValue(f.definitions.get('pdf_annotation_create')!, result) as typeof result
    assert.equal(model.revision, result.revision)
    assert.equal(model.annotations.length, 2)
    await assert.rejects(f.run('pdf_annotation_create', args), { code: 'pdf/stale-revision' })
    const undone = await f.state.workspaces.execute(f.sessionId, { action: 'undo', sessionId: f.sessionId,
      id: f.opened.documentId, revision: result.revision }, agent(f.sessionId), signal)
    assert.ok('bytes' in undone)
    assert.equal(undone.canUndo, false)
    assert.ok(result.annotationIds.every(id => !undone.document.annotations.some(mark => mark.id === id)))
    assert.equal(f.state.writes(), 0)
  } finally { await f.dispose() }
})

test('pdf_page_read rejects a snapshot invalidated during native extraction', async () => {
  const state = memoryWorkspace(await nativeFixture())
  const sessionId = 'pdf-read-stale'
  const opened = await state.workspaces.execute(sessionId, {
    action: 'open', sessionId, address: `dsh-resource://file/session/${sessionId}//fixtures/native.pdf`,
  }, agent(sessionId), signal)
  assert.ok('bytes' in opened)
  const { ctx, definitions } = captureTools()
  registerPdfAgentTools(ctx, {
    ...state.workspaces,
    readSnapshot(id: string, documentId: string) {
      const current = state.workspaces.readSnapshot(id, documentId)
      return { ...current, revision: current.revision + 1 }
    },
  }, {
    async readPageText(id: string, documentId: string) {
      return { snapshot: state.workspaces.readSnapshot(id, documentId),
        content: { items: [], styles: {}, lang: null } }
    },
  } as never, { current: () => [] })
  try {
    await assert.rejects(readTool(definitions, 'pdf_page_read', { documentId: opened.id, page: 1 }, sessionId),
      { code: 'pdf/stale-reader' })
  } finally { await state.workspaces.dispose() }
})

test('pdf_current exposes only fresh reader hints from the caller session', async () => {
  const state = memoryWorkspace(await nativeFixture())
  const sessionId = 'pdf-current-owner'
  const opened = await state.workspaces.execute(sessionId, {
    action: 'open', sessionId,
    address: `dsh-resource://file/session/${sessionId}//fixtures/native.pdf`,
  }, agent(sessionId), signal)
  assert.ok('bytes' in opened)
  let now = 0, protectedReader = false
  const workspaces = { ...state.workspaces,
    readSnapshot(...args: Parameters<typeof state.workspaces.readSnapshot>) {
      const snapshot = state.workspaces.readSnapshot(...args)
      return protectedReader ? { ...snapshot, document: { ...snapshot.document, encrypted: true } } : snapshot
    } }
  const readerContexts = createReaderContexts(workspaces, 90, () => now)
  const { ctx, definitions } = captureTools()
  registerPdfAgentTools(ctx, workspaces, {} as never, readerContexts)
  try {
    const initial = await readTool(definitions, 'pdf_current', {}, sessionId) as Record<string, unknown>
    assert.equal(initial.status, 'none')
    assert.deepEqual(initial.documents, [])

    readerContexts.update(sessionId, {
      action: 'set', sessionId, tabId: 'reader-a', leaseId: 'lease-a', sequence: 1,
      documentId: opened.id, contentVersion: opened.contentVersion, page: 3,
    })
    const active = await readTool(definitions, 'pdf_current', {}, sessionId) as Record<string, unknown>
    assert.equal(active.status, 'active')
    assert.deepEqual(plainToolValue(definitions.get('pdf_current')!, active), active)
    assert.deepEqual(active.documents, [{
      documentId: opened.id, tabId: 'reader-a', path: opened.path, page: 3, pageCount: 4,
      revision: opened.revision, contentVersion: opened.contentVersion,
    }])
    protectedReader = true
    const hidden = await readTool(definitions, 'pdf_current', {}, sessionId) as Record<string, unknown>
    assert.deepEqual(hidden, { status: 'none', documents: [] }, 'Reader presence must not expose a protected document ID or path')
    const protectedStatus = await readTool(definitions, 'pdf_status', { documentId: opened.id }, sessionId) as Record<string, unknown>
    assert.equal(protectedStatus.documentId, opened.id, 'status remains available for an authorized protected working copy')
    protectedReader = false
    const otherSession = await readTool(definitions, 'pdf_current', {}, 'pdf-current-other') as Record<string, unknown>
    assert.equal(otherSession.status, 'none')
    assert.deepEqual(otherSession.documents, [])

    readerContexts.update(sessionId, {
      action: 'set', sessionId, tabId: 'reader-b', leaseId: 'lease-b', sequence: 2,
      documentId: opened.id, contentVersion: opened.contentVersion, page: 4,
    })
    const ambiguous = await readTool(definitions, 'pdf_current', {}, sessionId) as Record<string, unknown>
    assert.equal(ambiguous.status, 'multiple')
    assert.equal((ambiguous.documents as unknown[]).length, 2)

    readerContexts.update(sessionId, {
      action: 'clear', sessionId, tabId: 'reader-b', leaseId: 'lease-b', sequence: 3,
    })
    const oneAgain = await readTool(definitions, 'pdf_current', {}, sessionId) as Record<string, unknown>
    assert.equal(oneAgain.status, 'active')

    readerContexts.update(sessionId, {
      action: 'clear', sessionId, tabId: 'reader-a', leaseId: 'lease-a', sequence: 4,
    })
    const cleared = await readTool(definitions, 'pdf_current', {}, sessionId) as Record<string, unknown>
    assert.equal(cleared.status, 'none')
    assert.deepEqual(cleared.documents, [])

    // A different tab's higher-sequence clear must not suppress this tab's
    // independently ordered update when RPC replies arrive out of order.
    readerContexts.update(sessionId, {
      action: 'clear', sessionId, tabId: 'reader-a', leaseId: 'lease-a', sequence: 12,
    })
    readerContexts.update(sessionId, {
      action: 'set', sessionId, tabId: 'reader-b', leaseId: 'lease-b2', sequence: 11,
      documentId: opened.id, contentVersion: opened.contentVersion, page: 4,
    })
    const stillVisible = await readTool(definitions, 'pdf_current', {}, sessionId) as Record<string, unknown>
    assert.equal(stillVisible.status, 'active')
    readerContexts.update(sessionId, {
      action: 'clear', sessionId, tabId: 'reader-b', leaseId: 'lease-b2', sequence: 13,
    })

    readerContexts.update(sessionId, {
      action: 'set', sessionId, tabId: 'reader-a', leaseId: 'lease-a', sequence: 14,
      documentId: opened.id, contentVersion: opened.contentVersion, page: 2,
    })
    now = 91
    const expired = await readTool(definitions, 'pdf_current', {}, sessionId) as Record<string, unknown>
    assert.equal(expired.status, 'none')
    assert.deepEqual(expired.documents, [])
  } finally {
    readerContexts.dispose()
    await state.workspaces.dispose()
  }
})

test('pdf_keyword_search returns bounded hits and resumes a dense page using only its stable searchId', async () => {
  const state = memoryWorkspace(await nativeFixture())
  const sessionId = 'pdf-search-owner'
  const opened = await state.workspaces.execute(sessionId, {
    action: 'open', sessionId,
    address: `dsh-resource://file/session/${sessionId}//fixtures/native.pdf`,
  }, agent(sessionId), signal)
  assert.ok('bytes' in opened)
  const pageText = 'needle '.repeat(25)
  let staleRead = false
  const pdfService = {
    async readPageText(callerSession: string, documentId: string, page: number, readSignal: AbortSignal) {
      readSignal.throwIfAborted()
      const snapshot = state.workspaces.readSnapshot(callerSession, documentId)
      return { snapshot: staleRead ? { ...snapshot, revision: snapshot.revision + 1 } : snapshot,
        content: { items: page === 1 ? [{
        str: pageText, transform: [1, 0, 0, 1, 0, 0], width: 100, height: 10,
        dir: 'ltr', fontName: 'Helvetica', hasEOL: false,
      }] : [], styles: {}, lang: null } }
    },
  }
  const { ctx, definitions } = captureTools()
  const references = createMemoryEvidenceReferenceStore()
  const dispose = registerPdfAgentTools(ctx, state.workspaces, pdfService as never, { current: () => [] }, references)
  try {
    const first = await readTool(definitions, 'pdf_keyword_search', {
      documentId: opened.id, query: 'needle',
    }, sessionId) as { matches: { page: number; offset: number; evidence: { refId: string } }[];
      searchId: string; hasMore: boolean }
    assert.equal(first.matches.length, 20)
    assert.match(first.searchId, /^txt_[a-f0-9]{12}$/)
    assert.equal(first.hasMore, true)
    assert.equal('nextCursor' in first, false)

    const second = await readTool(definitions, 'pdf_keyword_search', {
      searchId: first.searchId,
    }, sessionId) as typeof first
    assert.equal(second.matches.length, 5)
    assert.equal(second.searchId, first.searchId)
    assert.equal(second.hasMore, false)
    assert.equal('nextCursor' in second, false)
    const offsets = [...first.matches, ...second.matches].map(match => match.offset)
    assert.deepEqual(offsets, Array.from({ length: 25 }, (_, index) => index * 7))
    const refIds = [...first.matches, ...second.matches].map(match => match.evidence.refId)
    assert.equal(new Set(refIds).size, 25, 'repeated words retain independent exact evidence references')
    for (const match of [...first.matches, ...second.matches]) {
      const saved = references.get(match.evidence.refId)!
      assert.equal(saved.sessionId, sessionId)
      assert.equal(saved.evidence.source, 'pdf-text')
      assert.equal(saved.evidence.locator.kind, 'text-window')
      if (saved.evidence.locator.kind === 'text-window') {
        assert.equal(saved.evidence.locator.startUtf16, match.offset)
        assert.equal(saved.evidence.locator.endUtf16, match.offset + 'needle'.length)
      }
    }
    for (const extra of [{ documentId: opened.id }, { query: 'Needle' }, { query: 'needle' },
      { fromPage: 1 }, { offset: 0 }, { cursor: 'legacy-cursor' }]) {
      await assert.rejects(readTool(definitions, 'pdf_keyword_search', {
        searchId: first.searchId, ...extra,
      }, sessionId))
    }
    await assert.rejects(readTool(definitions, 'pdf_keyword_search', {
      documentId: opened.id, query: 'needle', cursor: { page: 1, offset: 1 },
    }, sessionId))
    await assert.rejects(readTool(definitions, 'pdf_keyword_search', {
      documentId: opened.id, query: 'needle', fromPage: 5,
    }, sessionId), { code: 'pdf/invalid-page' })
    staleRead = true
    await assert.rejects(readTool(definitions, 'pdf_keyword_search', {
      documentId: opened.id, query: 'needle',
    }, sessionId), { code: 'pdf/stale-reader' })
  } finally {
    await dispose()
    await state.workspaces.dispose()
  }
})

test('pdf_keyword_search continues beyond ten pages with its original query and initial offset', async () => {
  const f = await searchToolFixture(Array.from({ length: 24 }, (_, index) => `needle page ${index + 1}`))
  type Result = { searchId: string; hasMore: boolean; fromPage: number; throughPage: number;
    matches: Array<{ page: number; offset: number }> }
  try {
    let result = await f.run('pdf_keyword_search', { documentId: f.opened.documentId, query: 'needle',
      fromPage: 2, offset: 7 }) as Result
    assert.equal(result.hasMore, true)
    assert.equal(result.fromPage, 2)
    assert.equal(result.throughPage, 11)
    const searchId = result.searchId, matches = [...result.matches]
    for (let count = 0; result.hasMore && count < 5; count++) {
      result = await f.run('pdf_keyword_search', { searchId }) as Result
      assert.equal(result.searchId, searchId)
      assert.equal('nextCursor' in result, false)
      matches.push(...result.matches)
    }
    assert.equal(result.hasMore, false)
    assert.equal(result.throughPage, 24)
    assert.deepEqual(matches.map(match => [match.page, match.offset]),
      Array.from({ length: 22 }, (_, index) => [index + 3, 0]))
    assert.deepEqual(f.reads, Array.from({ length: 23 }, (_, index) => index + 2),
      'each page after the initial position is scanned once without skips or repeated initial offsets')
  } finally { await f.dispose() }
})

test('pdf_semantic_search requires an explicit build and reads a completed 24-page scope in one request', async () => {
  const embeddings = new EmbeddingRegistry()
  const embeddingCalls: Array<{ purpose: string; texts: readonly string[] }> = []
  embeddings.register({
    descriptor: { id: 'fixture', name: 'Fixture encoder', execution: 'local', version: '1' },
    describe: () => ({ engineId: 'fixture', engineVersion: '1', model: 'fixture', modelRevision: '1',
      dimensions: 2, maxBatchSize: 2, maxInputCharacters: 16000, encoding: 'fixture', fingerprint: 'fixture-v1' }),
    async embed(request) {
      embeddingCalls.push({ purpose: request.purpose, texts: [...request.texts] })
      return request.texts.map(text => /atomic|rollback|all.or.nothing/i.test(text) ? [1, 0] : [0, 1])
    },
  })
  const f = await searchToolFixture(Array.from({ length: 27 }, (_, index) => index % 3 === 0
    ? `Atomicity enables rollback of a transaction on page ${index + 1}.`
    : `An unrelated database introduction on page ${index + 1}.`), embeddings)
  type Result = { searchId: string; hasMore: boolean; status: string; requestedMode: string; effectiveMode: string;
    indexGeneration: string; scope: { fromPage: number; toPage: number };
    coverage: { indexedPages: number; totalPages: number; embeddedChunks: number; totalChunks: number };
    candidates: Array<{ page: number; quote: string; evidence: { refId: string } }> }
  try {
    const input = { documentId: f.opened.documentId, query: 'all-or-nothing commit',
      topK: 3, fromPage: 2, maxPages: 24 }
    await assert.rejects(f.run('pdf_semantic_search', input), { code: 'pdf/index-not-ready' })
    assert.equal(embeddingCalls.length, 0)
    assert.equal(f.reads.length, 0)
    await f.retrieval.prepare(f.sessionId, { documentId: input.documentId, fromPage: input.fromPage, maxPages: input.maxPages }, signal)
    const built = embeddingCalls.length
    const result = await f.run('pdf_semantic_search', input) as Result
    assert.match(result.searchId, /^rel_[a-f0-9]{12}$/)
    assert.equal(result.requestedMode, 'semantic')
    assert.equal(result.effectiveMode, 'semantic')
    assert.deepEqual(result.scope, { fromPage: 2, toPage: 25 })
    assert.equal(result.coverage.totalPages, 24)
    assert.equal('nextCursor' in result, false)
    assert.deepEqual(embeddingCalls.slice(built), [{ purpose: 'query', texts: [input.query] }])
    assert.equal(result.status, 'complete')
    assert.equal(result.hasMore, false)
    assert.equal(result.coverage.indexedPages, 24)
    assert.equal(result.coverage.embeddedChunks, result.coverage.totalChunks)
    assert.equal(result.candidates.length, 3, 'topK bounds the ranking over all indexed pages')
    const beforeRender = structuredClone(result)
    const projected = documentToolValue(f.definitions.get('pdf_semantic_search')!, result) as {
      candidates: Array<{ quote: string; evidence: Record<string, unknown> }>
    }
    assert.deepEqual(projected.candidates.map(candidate => candidate.quote), result.candidates.map(candidate => candidate.quote))
    assert.ok(projected.candidates.every(candidate => !('snapshot' in candidate.evidence)))
    assert.deepEqual(result, beforeRender, 'the content label must not change semantic Host provenance')
    assert.ok(result.candidates.every(candidate => candidate.page >= 2 && candidate.page <= 25 && candidate.evidence.refId))
    assert.deepEqual([...new Set(f.reads)].sort((a, b) => a - b), Array.from({ length: 24 }, (_, index) => index + 2))
    assert.equal(f.retrievalInputs.length, 2)
    await assert.rejects(f.run('pdf_semantic_search', { searchId: result.searchId }), { code: 'pdf/search-complete' })
    assert.deepEqual(embeddingCalls.filter(call => call.purpose === 'query').map(call => call.texts), [[input.query]])
  } finally { await f.dispose(); embeddings.dispose() }
})

test('searchIds reject mixed inputs, wrong tools, unknown IDs and foreign or disposed sessions', async () => {
  const embeddings = new EmbeddingRegistry()
  embeddings.register({ descriptor: { id:'fixture',name:'Fixture',execution:'local',version:'1' },
    describe: () => ({ engineId:'fixture',engineVersion:'1',model:'fixture',modelRevision:'1',dimensions:2,maxBatchSize:32,maxInputCharacters:16000,encoding:'fixture',fingerprint:'fixture-v1' }),
    async embed(r) { return r.texts.map(() => [1,0]) } })
  const f = await searchToolFixture(Array.from({ length: 25 }, (_, index) => `needle evidence on page ${index + 1}`), embeddings)
  try {
    const text = await f.run('pdf_keyword_search', { documentId: f.opened.documentId, query: 'needle' }) as { searchId: string }
    await f.retrieval.prepare(f.sessionId, { documentId: f.opened.documentId }, signal)
    const related = await f.run('pdf_semantic_search', { documentId: f.opened.documentId, query: 'needle evidence' }) as { searchId: string }
    await f.run('pdf_open', { path: '/fixtures/native.pdf' }, 'foreign-session')
    const readsBeforeRejection = f.reads.length
    for (const [name, result, other] of [['pdf_keyword_search', text, related], ['pdf_semantic_search', related, text]] as const) {
      const prefix = name === 'pdf_keyword_search' ? 'txt' : 'rel'
      await assert.rejects(f.run(name, { searchId: `${prefix}_000000000000` }), /search|unknown|expired|unavailable/i)
      await assert.rejects(f.run(name, { searchId: other.searchId }), /search|tool|invalid/i)
      await assert.rejects(f.run(name, { searchId: result.searchId }, 'foreign-session'), /search|session|unavailable/i)
      for (const extra of [{ documentId: f.opened.documentId }, { query: 'needle evidence' },
        { fromPage: 1 }, { maxPages: 3 }, { terms: ['needle'] }, { mode: 'hybrid' }, { topK: 2 },
        { offset: 0 }, { cursor: 'legacy-cursor' }]) {
        await assert.rejects(f.run(name, { searchId: result.searchId, ...extra }))
      }
      await assert.rejects(f.run(name, { documentId: f.opened.documentId, query: 'needle evidence',
        cursor: 'legacy-cursor' }))
    }
    assert.equal(f.reads.length, readsBeforeRejection, 'invalid handles and inputs must not reach page extraction')
    f.detach()
    await new Promise<void>(resolve => setImmediate(resolve))
    await f.run('pdf_open', { path: '/fixtures/native.pdf' })
    await assert.rejects(f.run('pdf_keyword_search', { searchId: text.searchId }), /search|session|disposed|expired|unavailable/i)
    await assert.rejects(f.run('pdf_semantic_search', { searchId: related.searchId }), /search|session|disposed|expired|unavailable/i)
    await f.dispose(); embeddings.dispose()
    await assert.rejects(f.run('pdf_keyword_search', { searchId: text.searchId }), /unload|unavailable|disposed/i)
    await assert.rejects(f.run('pdf_semantic_search', { searchId: related.searchId }), /unload|unavailable|disposed/i)
  } finally { await f.dispose(); embeddings.dispose() }
})

test('pdf_keyword_search searchId continuations retain revision checks after a shared draft changes', async () => {
  const f = await searchToolFixture(Array.from({ length: 25 }, (_, index) => `needle evidence on page ${index + 1}`))
  try {
    const text = await f.run('pdf_keyword_search', { documentId: f.opened.documentId, query: 'needle' }) as { searchId: string }
    const current = f.state.workspaces.readSnapshot(f.sessionId, f.opened.documentId)
    await f.state.workspaces.execute(f.sessionId, { action: 'change', sessionId: f.sessionId,
      id: f.opened.documentId, revision: current.revision, operations: [{ type: 'add', annotation: {
        id: 'changed-between-search-steps', page: 1, subtype: 'Text', rect: [20, 20, 30, 30], contents: 'New draft',
      } }] }, agent(f.sessionId), signal)
    await assert.rejects(f.run('pdf_keyword_search', { searchId: text.searchId }), { code: 'pdf/stale-reader' })
  } finally { await f.dispose() }
})

test('an ID-only search continuation pins a resumed background document through concurrent close', async () => {
  const f = await searchToolFixture(Array.from({ length: 12 }, (_, index) => `needle page ${index + 1}`))
  let beginRead!: () => void, finishRead!: () => void
  const started = new Promise<void>(resolve => { beginRead = resolve })
  const pending = new Promise<void>(resolve => { finishRead = resolve })
  try {
    const first = await f.run('pdf_keyword_search', { documentId: f.opened.documentId, query: 'needle' }) as {
      searchId: string; hasMore: boolean
    }
    assert.equal(first.hasMore, true)
    assert.equal((await f.run('pdf_close', { documentId: f.opened.documentId }) as { status: string }).status, 'released')
    assert.equal(f.state.workspaces.listDocuments().find(item => item.id === f.opened.documentId)!.resident, false)
    f.beforeRead(async page => { if (page === 11) { beginRead(); await pending } })
    const continuing = f.run('pdf_keyword_search', { searchId: first.searchId })
    // A missing handle-to-document resolver rejects before extraction, instead
    // of leaving this test awaiting a gate that can never open.
    await Promise.race([started, continuing.then(() => { throw new Error('Continuation did not wait at page 11') })])
    assert.equal(f.state.workspaces.listDocuments().find(item => item.id === f.opened.documentId)!.pins, 1)
    const closesBefore = f.nativeClosed.length
    const closed = await f.run('pdf_close', { documentId: f.opened.documentId }) as { status: string }
    assert.equal(closed.status, 'retained-operation')
    assert.equal(f.nativeClosed.length, closesBefore)
    finishRead()
    const result = await continuing as { searchId: string; hasMore: boolean; matches: Array<{ page: number }> }
    assert.equal(result.searchId, first.searchId)
    assert.equal(result.hasMore, false)
    assert.deepEqual(result.matches.map(match => match.page), [11, 12])
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(f.state.workspaces.listDocuments().find(item => item.id === f.opened.documentId)!.pins, 0)
    assert.equal(f.state.workspaces.listDocuments().find(item => item.id === f.opened.documentId)!.resident, false)
    assert.equal(f.nativeClosed.length, closesBefore + 1)
  } finally { finishRead(); await f.dispose() }
})

test('pdf_page_read retrieves actual PDFium text through the Host service', {
  skip: !existsSync(nativeExecutable),
}, async () => {
  const state = memoryWorkspace(await nativeFixture())
  const pdfService = createPdfService(state.workspaces, { executable: nativeExecutable, subprocess: nativeTestSubprocess })
  const sessionId = 'pdf-native-agent'
  const opened = await state.workspaces.execute(sessionId, {
    action: 'open', sessionId,
    address: `dsh-resource://file/session/${sessionId}//fixtures/native.pdf`,
  }, agent(sessionId), signal)
  assert.ok('bytes' in opened)
  const { ctx, definitions } = captureTools()
  registerPdfAgentTools(ctx, state.workspaces, pdfService, { current: () => [] })
  try {
    const result = await readTool(definitions, 'pdf_page_read', {
      documentId: opened.id, page: 1,
    }, sessionId) as Record<string, unknown>
    assert.equal(result.status, 'ok')
    assert.equal(result.text, 'Native PDF test page 1')
    assert.equal(result.documentId, opened.id)
    assert.equal(result.page, 1)
  } finally {
    await pdfService.dispose()
    await state.workspaces.dispose()
  }
})

test('pdf_annotation_list ignores navigation entries and never reads text for a page without marks', async () => {
  const state = memoryWorkspace(await nativeFixture())
  const { ctx, definitions } = captureTools()
  let textReads = 0
  registerPdfAgentTools(ctx, state.workspaces,
    { async readPageText() { textReads++; throw new Error('a page without text marks must not read page text') },
      async releaseDocument() {} } as never,
    { current: () => [] })
  const sessionId = 'pdf-annotations-links'
  try {
    // Every fixture page carries two Link annotations, which are navigation.
    const opened = await state.workspaces.execute(sessionId, { action: 'open', sessionId,
      address: `dsh-resource://file/session/${sessionId}//fixtures/native.pdf` }, agent(sessionId), signal)
    assert.ok('bytes' in opened)
    const linksOnly = await readTool(definitions, 'pdf_annotation_list', { documentId: opened.id, page: 1 }, sessionId) as Record<string, unknown>
    assert.equal(linksOnly.total, 0)
    assert.deepEqual(linksOnly.annotations, [])
    assert.equal(linksOnly.nextCursor, null)
    assert.equal(linksOnly.pageCount, 4)
    assert.equal(textReads, 0)

    // A note carries no covered text, so adding one must not start a text read
    // either: only marks with quadrilaterals pay for that.
    await state.workspaces.execute(sessionId, { action: 'change', sessionId, id: opened.id,
      revision: opened.revision, operations: [{ type: 'add', annotation: { id: 'note-only', page: 1,
        subtype: 'Text', rect: [60, 200, 80, 220], color: [1, 0.85, 0], contents: 'A note' } }] },
      agent(sessionId), signal)
    const withNote = await readTool(definitions, 'pdf_annotation_list', { documentId: opened.id, page: 1 }, sessionId) as
      { total: number; annotations: Record<string, unknown>[] }
    assert.equal(withNote.total, 1)
    assert.equal(withNote.annotations[0]!.subtype, 'Text')
    assert.equal(withNote.annotations[0]!.draft, true)
    assert.equal(textReads, 0)
  } finally {
    await state.workspaces.dispose()
  }
})

test('pdf_annotation_list rejects a result when an annotation changes during its text read', async () => {
  const state = memoryWorkspace(await nativeFixture())
  const sessionId = 'pdf-annotations-race'
  const opened = await state.workspaces.execute(sessionId, { action: 'open', sessionId,
    address: `dsh-resource://file/session/${sessionId}//fixtures/native.pdf` }, agent(sessionId), signal)
  assert.ok('bytes' in opened)
  const added = await state.workspaces.execute(sessionId, { action: 'change', sessionId, id: opened.id,
    revision: opened.revision, operations: [{ type: 'add', annotation: {
      id: 'racing-highlight', page: 1, subtype: 'Highlight', rect: [42, 320, 170, 342],
      quadPoints: [42, 342, 170, 342, 42, 320, 170, 320], contents: 'Original comment',
    } }] }, agent(sessionId), signal)
  assert.ok('bytes' in added)
  const beforeRead = state.workspaces.readSnapshot(sessionId, opened.id)
  let enterRead!: () => void
  let finishRead!: () => void
  const readStarted = new Promise<void>(resolve => { enterRead = resolve })
  const readReleased = new Promise<void>(resolve => { finishRead = resolve })
  const { ctx, definitions } = captureTools()
  registerPdfAgentTools(ctx, state.workspaces, {
    async readPageText() {
      enterRead()
      await readReleased
      return { snapshot: beforeRead, content: { items: [], styles: {}, lang: null } }
    },
    async releaseDocument() {},
  } as never, { current: () => [] })
  try {
    const pending = readTool(definitions, 'pdf_annotation_list', { documentId: opened.id, page: 1 }, sessionId)
    await readStarted
    const latest = state.workspaces.readSnapshot(sessionId, opened.id)
    await state.workspaces.execute(sessionId, { action: 'change', sessionId, id: opened.id,
      revision: latest.revision, operations: [{ type: 'update', id: 'racing-highlight',
        patch: { contents: 'Updated while readPageText was pending' } }] }, agent(sessionId), signal)
    finishRead()
    await assert.rejects(pending, (error: unknown) => (error as { code?: string }).code === 'pdf/stale-reader')
  } finally {
    finishRead()
    await state.workspaces.dispose()
  }
})

test('pdf_annotation_list refuses text extracted from a different revision', async () => {
  const state = memoryWorkspace(await nativeFixture())
  const sessionId = 'pdf-annotations-extraction-stale'
  const opened = await state.workspaces.execute(sessionId, { action: 'open', sessionId,
    address: `dsh-resource://file/session/${sessionId}//fixtures/native.pdf` }, agent(sessionId), signal)
  assert.ok('bytes' in opened)
  await state.workspaces.execute(sessionId, { action: 'change', sessionId, id: opened.id,
    revision: opened.revision, operations: [{ type: 'add', annotation: {
      id: 'highlight', page: 1, subtype: 'Highlight', rect: [42, 320, 170, 342],
      quadPoints: [42, 342, 170, 342, 42, 320, 170, 320],
    } }] }, agent(sessionId), signal)
  const { ctx, definitions } = captureTools()
  registerPdfAgentTools(ctx, state.workspaces, {
    async readPageText(callerSession: string, id: string) {
      const snapshot = state.workspaces.readSnapshot(callerSession, id)
      return { snapshot: { ...snapshot, revision: snapshot.revision + 1 },
        content: { items: [], styles: {}, lang: null } }
    },
    async releaseDocument() {},
  } as never, { current: () => [] })
  try {
    await assert.rejects(readTool(definitions, 'pdf_annotation_list', {
      documentId: opened.id, page: 1,
    }, sessionId), { code: 'pdf/stale-reader' })
  } finally { await state.workspaces.dispose() }
})

test('pdf_annotation_list rejects an offset cursor from an earlier annotation revision', async () => {
  const state = memoryWorkspace(await nativeFixture())
  const sessionId = 'pdf-annotations-cursor'
  const opened = await state.workspaces.execute(sessionId, { action: 'open', sessionId,
    address: `dsh-resource://file/session/${sessionId}//fixtures/native.pdf` }, agent(sessionId), signal)
  assert.ok('bytes' in opened)
  const note = (id: string) => ({ id, page: 1, subtype: 'Text' as const,
    rect: [60, 200, 80, 220] as [number, number, number, number], contents: id })
  const { ctx, definitions } = captureTools()
  registerPdfAgentTools(ctx, state.workspaces,
    { async readPageText() { throw new Error('Text notes must not trigger a text read') }, async releaseDocument() {} } as never,
    { current: () => [] })
  try {
    await state.workspaces.execute(sessionId, { action: 'change', sessionId, id: opened.id,
      revision: opened.revision, operations: [{ type: 'add', annotation: note('a-note') },
        { type: 'add', annotation: note('b-note') }] }, agent(sessionId), signal)
    const first = await readTool(definitions, 'pdf_annotation_list', {
      documentId: opened.id, page: 1, limit: 1,
    }, sessionId) as { annotations: { id: string }[]; nextCursor: unknown }
    assert.deepEqual(first.annotations.map(item => item.id), ['a-note'])
    assert.notEqual(first.nextCursor, null)
    await assert.rejects(readTool(definitions, 'pdf_annotation_list', {
      documentId: opened.id, page: 1, cursor: 'not-a-canonical-cursor',
    }, sessionId), { code: 'pdf/invalid-window' })
    const beforeEdit = state.workspaces.readSnapshot(sessionId, opened.id)
    await state.workspaces.execute(sessionId, { action: 'change', sessionId, id: opened.id,
      revision: beforeEdit.revision, operations: [{ type: 'add', annotation: note('0-note') }] }, agent(sessionId), signal)
    // A bare offset of 1 would now return a-note twice. The continuation must
    // be tied to the revision that produced it and refused after the edit.
    await assert.rejects(readTool(definitions, 'pdf_annotation_list', {
      documentId: opened.id, page: 1, cursor: first.nextCursor, limit: 1,
    }, sessionId), (error: unknown) => (error as { code?: string }).code === 'pdf/stale-reader')
  } finally {
    await state.workspaces.dispose()
  }
})

test('pdf_annotation_list bounds long document metadata without losing pagination', async () => {
  const state = memoryWorkspace(await nativeFixture())
  const sessionId = 'pdf-annotations-output-budget'
  const opened = await state.workspaces.execute(sessionId, { action: 'open', sessionId,
    address: `dsh-resource://file/session/${sessionId}//fixtures/native.pdf` }, agent(sessionId), signal)
  assert.ok('bytes' in opened)
  const { ctx, definitions } = captureTools()
  registerPdfAgentTools(ctx, state.workspaces,
    { async readPageText() { throw new Error('Text notes must not trigger a text read') }, async releaseDocument() {} } as never,
    { current: () => [] })
  try {
    await state.workspaces.execute(sessionId, { action: 'change', sessionId, id: opened.id,
      revision: opened.revision, operations: Array.from({ length: 50 }, (_, index) => ({ type: 'add' as const,
        annotation: { id: `note-${String(index).padStart(2, '0')}-${'I'.repeat(190)}`,
          page: 1, subtype: 'Text' as const, rect: [60, 200, 80, 220] as [number, number, number, number],
          contents: 'C'.repeat(4000), author: 'A'.repeat(1024) } })) }, agent(sessionId), signal)

    const seen = new Set<string>()
    let cursor: unknown
    for (let request = 0; request < 50; request++) {
      const result = await readTool(definitions, 'pdf_annotation_list', {
        documentId: opened.id, page: 1, limit: 50,
        ...(cursor === undefined ? {} : { cursor }),
      }, sessionId) as { total: number; annotations: Array<{ id: string; author?: string; contents?: string }>; nextCursor: unknown }
      assert.equal(result.total, 50)
      assert.ok(JSON.stringify(result).length <= 32_768, 'one tool response must fit its total character budget')
      assert.ok(result.annotations.length > 0, 'a bounded page must still make progress')
      for (const annotation of result.annotations) {
        assert.ok(!seen.has(annotation.id), 'continuation must not repeat an annotation')
        seen.add(annotation.id)
        assert.ok((annotation.author?.length ?? 0) < 1024, 'untrusted author metadata must be clipped')
        assert.ok((annotation.contents?.length ?? 0) < 4000, 'untrusted comments must be clipped')
      }
      if (result.nextCursor === null) break
      cursor = result.nextCursor
    }
    assert.equal(seen.size, 50, 'all annotations remain reachable through pagination')
  } finally {
    await state.workspaces.dispose()
  }
})

test('pdf_annotation_list reports page markup with covered text, draft state and pagination', {
  skip: !existsSync(nativeExecutable),
}, async () => {
  const state = memoryWorkspace(await nativeFixture())
  const pdfService = createPdfService(state.workspaces, { executable: nativeExecutable, subprocess: nativeTestSubprocess })
  const sessionId = 'pdf-annotations-page'
  const { ctx, definitions } = captureTools()
  registerPdfAgentTools(ctx, state.workspaces, pdfService, { current: () => [] })
  try {
    const opened = await state.workspaces.execute(sessionId, { action: 'open', sessionId,
      address: `dsh-resource://file/session/${sessionId}//fixtures/native.pdf` }, agent(sessionId), signal)
    assert.ok('bytes' in opened)
    // Take the quadrilateral from the page's own text run, so the covered-text
    // expectation is derived from the file rather than guessed.
    const read = await pdfService.readPageText(sessionId, opened.id, 1, signal)
    const run = read.content.items.find(item => item.str.includes('Native PDF test page 1'))
    assert.ok(run, 'the fixture page keeps its text run')
    const [a, b, , , x, y] = run.transform
    assert.equal(Math.hypot(a, b) > 0, true)
    const top = y + run.height * 0.8, bottom = y - run.height * 0.2, right = x + run.width
    const highlight = { id: 'probe-highlight', page: 1, subtype: 'Highlight',
      rect: [x, bottom, right, top],
      quadPoints: [x, top, right, top, x, bottom, right, bottom], color: [1, 0, 0] }
    const note = { id: 'probe-note', page: 1, subtype: 'Text', rect: [60, 200, 80, 220],
      color: [1, 0.85, 0], contents: 'Comment kept in the file' }
    await state.workspaces.execute(sessionId, { action: 'change', sessionId, id: opened.id,
      revision: opened.revision, operations: [{ type: 'add', annotation: highlight }, { type: 'add', annotation: note }] },
      agent(sessionId), signal)

    const result = await readTool(definitions, 'pdf_annotation_list', { documentId: opened.id, page: 1 }, sessionId) as
      { total: number; nextCursor: string | null; annotations: Record<string, unknown>[] }
    // Links are excluded; only the two marks added above remain.
    assert.equal(result.total, 2)
    assert.deepEqual(result.annotations.map(annotation => annotation.subtype), ['Highlight', 'Text'])
    const [mark, sticky] = result.annotations
    assert.equal(mark.draft, true, 'unsaved additions are marked as drafts')
    assert.deepEqual(mark.color, [1, 0, 0])
    assert.match(String(mark.excerpt), /Native PDF test page 1/)
    assert.equal(sticky.contents, 'Comment kept in the file')

    const first = await readTool(definitions, 'pdf_annotation_list', { documentId: opened.id, page: 1, limit: 1 }, sessionId) as
      { annotations: Record<string, unknown>[]; nextCursor: string | null }
    assert.equal(first.annotations.length, 1)
    assert.equal(typeof first.nextCursor, 'string')
    const second = await readTool(definitions, 'pdf_annotation_list', {
      documentId: opened.id, page: 1, cursor: first.nextCursor, limit: 1,
    }, sessionId) as { annotations: Record<string, unknown>[]; nextCursor: string | null }
    assert.equal(second.annotations[0]!.id, 'probe-note')
    assert.equal(second.nextCursor, null)
    await assert.rejects(readTool(definitions, 'pdf_annotation_list', {
      documentId: opened.id, page: 1, cursor: 1,
    }, sessionId), /string|cursor/i)

    // An empty page still answers, and a page outside the document is refused.
    const empty = await readTool(definitions, 'pdf_annotation_list', { documentId: opened.id, page: 4 }, sessionId) as Record<string, unknown>
    assert.equal(empty.total, 0)
    await assert.rejects(readTool(definitions, 'pdf_annotation_list', { documentId: opened.id, page: 5 }, sessionId),
      /outside the document/)
  } finally {
    await pdfService.dispose()
    await state.workspaces.dispose()
  }
})
