import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { inflateSync } from 'node:zlib'
import { createPdfPageContent } from '../src/layers/facade/search/retrieval/page-content.ts'
import { createPdfRetrieval } from '../src/layers/facade/search/host-retrieval.ts'
import { createLocalTesseractOcrBackend, createLocalTextRecovery } from '../src/engines/ocr/backends/local-tesseract.ts'
import { createPdfService } from '../src/capabilities/pdfium/pdf-service.ts'
import { encodePng } from '../src/capabilities/pdfium/png.ts'
import { createPageOcrArtifacts } from '../src/layers/derived/content/cache/page-ocr-artifacts.ts'
import { EmbeddingRegistry } from '../src/engines/embedding/sdk/index.ts'
import { createMemoryEvidenceReferenceStore, evidenceSha256 } from '../src/layers/facade/evidence/index.ts'
import { HostOcrService } from '../src/engines/ocr/service/index.ts'
import { defaultSettings } from '../src/shared/contracts.ts'
import { memoryWorkspace } from './native-fixture.ts'
import { classicPdf, plainPdf, pdfArray, pdfDict, pdfStream, pdfString, ref } from './fixtures/pdf-fixture-kit.ts'
import { NativeTestSubprocess } from './native-test-subprocess.ts'

const executable = process.env.DSH_PDF_NATIVE_HELPER ?? resolve(`dist/native/dsh-pdf-native${process.platform === 'win32' ? '.exe' : ''}`)
const localAssets = ['text-recovery.mjs', 'core/tesseract-core-lstm.js', 'lang/eng.traineddata.gz', 'lang/chi_sim.traineddata.gz']
const available = existsSync(executable) && localAssets.every(path => existsSync(resolve('dist/assets/ocr', path)))
if (process.env.DSH_PDF_REQUIRE_NATIVE_TESTS === '1' && !available) {
  throw new Error('Native page-content tests require the built native helper and bundled local OCR assets')
}
const signal = new AbortController().signal

/** Rasterize a text fixture once, then wrap its pixels in an image-only PDF. */
async function scannedFixture(): Promise<Uint8Array> {
  const source = plainPdf([{ size: [400, 200], lines: [
    { text: 'ORCHARD', x: 32, y: 120, size: 40 },
    { text: 'LOCAL OCR', x: 32, y: 70, size: 24 },
  ] }])
  const state = memoryWorkspace(source)
  const pdf = createPdfService(state.workspaces, { executable, subprocess: new NativeTestSubprocess() })
  const sessionId = 'rasterize-synthetic-page', agent = { session: { id: sessionId, header: {} } }
  try {
    const opened = await state.workspaces.execute(sessionId, { action: 'open', sessionId,
      address: `dsh-resource://file/session/${sessionId}//fixtures/native.pdf` }, agent, signal)
    assert.ok('bytes' in opened)
    const rendered = await pdf.renderOcrImage(sessionId, opened.id, 1, undefined, 1024, signal, false)
    const png = Buffer.from(rendered.png), imageData: Buffer[] = []
    let width = 0, height = 0, offset = 8
    while (offset + 12 <= png.length) {
      const length = png.readUInt32BE(offset), kind = png.toString('ascii', offset + 4, offset + 8)
      if (kind === 'IHDR') { width = png.readUInt32BE(offset + 8); height = png.readUInt32BE(offset + 12) }
      if (kind === 'IDAT') imageData.push(png.subarray(offset + 8, offset + 8 + length))
      offset += length + 12
      if (kind === 'IEND') break
    }
    const scanlines = inflateSync(Buffer.concat(imageData)), rgb = Buffer.alloc(width * height * 3)
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const sourceOffset = y * (width * 4 + 1) + 1 + x * 4, targetOffset = (y * width + x) * 3
      rgb[targetOffset] = scanlines[sourceOffset]!
      rgb[targetOffset + 1] = scanlines[sourceOffset + 1]!
      rgb[targetOffset + 2] = scanlines[sourceOffset + 2]!
    }
    return classicPdf([
      pdfDict({ Type: '/Catalog', Pages: ref(2) }),
      pdfDict({ Type: '/Pages', Kids: pdfArray([ref(3)]), Count: '1' }),
      pdfDict({ Type: '/Page', Parent: ref(2), MediaBox: '[0 0 400 200]', Resources: pdfDict({ XObject: pdfDict({ Im1: ref(6) }) }), Contents: ref(4) }),
      pdfStream(`q ${width} 0 0 ${height} 0 0 cm /Im1 Do Q`),
      pdfDict({ Producer: pdfString('DSH image-only test fixture') }),
      pdfStream(rgb.toString('latin1'), { Type: '/XObject', Subtype: '/Image', Width: String(width), Height: String(height), ColorSpace: '/DeviceRGB', BitsPerComponent: '8' }),
    ], 5)
  } finally { await pdf.dispose(); await state.workspaces.dispose() }
}

test('real image-only PDF becomes local OCR page content, searchable evidence and a reusable persistent cache',
  { skip: !available, timeout: 120_000 }, async () => {
    const bytes = await scannedFixture(), persisted = new Map<string, unknown>()
    const cache = { async get(key: string) { return structuredClone(persisted.get(key)) },
      async set(key: string, value: unknown) { persisted.set(key, structuredClone(value)) } }
    let recognitions = 0
    async function openAndSearch(reopened: boolean) {
      const state = memoryWorkspace(bytes), local = createLocalTextRecovery()
      let encodedInputs = 0
      const recovery = { ...local, async recognize(...args: Parameters<typeof local.recognize>) {
        recognitions++
        assert.equal(reopened, false, 'a stable local producer must reuse persisted content after service restart')
        return local.recognize(...args)
      } }
      const pdf = createPdfService(state.workspaces, { executable, subprocess: new NativeTestSubprocess(),
        textRecovery: recovery, ocrArtifacts: createPageOcrArtifacts({ cache }),
        async encodeOcrPng(rgba, width, height, maxEdge) {
          encodedInputs++
          assert.equal(Math.max(width, height), 2048, 'bundled indexing uses the same canonical image as read repair')
          return encodePng(rgba, width, height, maxEdge)
        } })
      const sessionId = reopened ? 'scanned-page-reopened' : 'scanned-page-first-open'
      const agent = { session: { id: sessionId, header: {} } }
      const settings = { ...defaultSettings, ocrEngine: 'local-tesseract', embeddingEngine: 'fixture-embedding',
        indexScanPages: true, indexImageDescriptions: false }
      const ocr = new HostOcrService(() => settings.ocrEngine), backend = createLocalTesseractOcrBackend(recovery)
      const unregister = ocr.register(backend)
      const pages = pdf
      const content = createPdfPageContent(state.workspaces, pages, { cache, settings: () => settings,
        ocr: () => ocr, image: () => undefined })
      const references = createMemoryEvidenceReferenceStore(), embeddings = new EmbeddingRegistry()
      let queryVectors = 0
      embeddings.register({ descriptor: { id: 'fixture-embedding', name: 'Synthetic test vectors', version: '1', execution: 'local' },
        describe: () => ({ engineId: 'fixture-embedding', engineVersion: '1', model: 'synthetic-fixture', modelRevision: '1',
          dimensions: 2, maxBatchSize: 16, maxInputCharacters: 1200, encoding: 'fixture', fingerprint: 'synthetic-page-content-v1' }),
        async availability() { return { status: 'available' } },
        async embed(request) { request.signal?.throwIfAborted(); if (request.purpose === 'query') queryVectors++
          return request.texts.map(() => [1, 0]) },
      })
      const retrieval = createPdfRetrieval(state.workspaces, pages, references, { cache, embeddings, content,
        settings: () => settings,
        retain: (session, id, active) => state.workspaces.acquire(session, id, agent, active) })
      try {
        const opened = await state.workspaces.execute(sessionId, { action: 'open', sessionId,
          address: `dsh-resource://file/session/${sessionId}//fixtures/native.pdf` }, agent, signal)
        assert.ok('bytes' in opened)
        const native = await pdf.readPageText(sessionId, opened.id, 1, signal)
        assert.deepEqual(native.content.items, [], 'the source has no hidden native text for retrieval to exploit')
        await content.prepare(sessionId, signal)
        const page = await content.read(sessionId, opened.id, 1, signal)
        assert.equal(page.nativeText.text, '')
        const recognized = page.blocks.flatMap(block => block.representations).find(rep => rep.kind === 'ocr-text')
        assert.ok(recognized)
        const ocrToken = recognized.text.trim().split(/\s+/)[0]
        assert.ok(ocrToken, 'local OCR should return some text for a readable image-only page')
        assert.equal(recognized.producer.id, 'local-tesseract')
        assert.equal(recognized.digest, evidenceSha256(recognized.text))
        assert.match(recognized.inputDigest!, /^sha256:[a-f0-9]{64}$/)
        assert.ok(recognized.spans?.length, 'real Tesseract words retain PDF-space source geometry')
        for (const span of recognized.spans) {
          assert.ok(span.rectPdf[0] >= 0 && span.rectPdf[1] >= 0 && span.rectPdf[2] <= 400 && span.rectPdf[3] <= 200)
          assert.ok(span.endUtf16 > span.startUtf16)
        }
        if (!reopened) {
          await assert.rejects(retrieval.search(sessionId, { documentId: opened.id, query: ocrToken!, mode: 'semantic' }, signal),
            { code: 'pdf/index-not-ready' })
          assert.equal(queryVectors, 0)
          await retrieval.prepare(sessionId, { documentId: opened.id }, signal)
        }
        for (const mode of ['lexical', 'semantic'] as const) {
          const result = await retrieval.search(sessionId, { documentId: opened.id, query: ocrToken!, mode }, signal)
          assert.equal(result.status, 'complete')
          assert.equal(result.effectiveMode, mode)
          assert.deepEqual(result.coverage.failedPages, [])
          assert.deepEqual(result.coverage.ocrPages, [1])
          const hit = result.candidates.find(candidate => candidate.quote.includes(ocrToken!))
          assert.ok(hit, `${mode} retrieval finds real recognized text`)
          assert.equal(hit.source, 'ocr-text')
          assert.equal(hit.annotationStatus, 'unavailable')
          assert.equal(hit.evidence.source, 'ocr-text')
          assert.equal(hit.evidence.precision, 'approximate-geometry')
          assert.equal(hit.evidence.locator.kind, 'pdf-region')
          assert.equal(hit.evidence.snapshot.text, hit.quote)
          assert.equal(hit.evidence.snapshot.sha256, evidenceSha256(hit.quote))
          assert.equal(references.get(hit.evidence.refId)?.sessionId, sessionId)
        }
        assert.ok(queryVectors > 0, 'semantic search really traverses the fake embedding registry')
        assert.equal(encodedInputs, reopened ? 0 : 1, 'cache hits do not render or encode another OCR input')
        assert.equal(state.writes(), 0)
        assert.deepEqual(state.current(), bytes)
        return recognized
      } finally {
        await retrieval.dispose()
        unregister(); ocr.dispose(); embeddings.dispose()
        await local.dispose(); await pdf.dispose(); await state.workspaces.dispose()
      }
    }
    const first = await openAndSearch(false)
    assert.equal(recognitions, 1)
    assert.ok([...persisted.keys()].some(key => key.startsWith('pagecontent_')))
    const reopened = await openAndSearch(true)
    assert.deepEqual(reopened, first, 'a fresh service and Session reuse the identical validated representation')
    assert.equal(recognitions, 1, 'cache rehydration must not run recognition again')
  })
