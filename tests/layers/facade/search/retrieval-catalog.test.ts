import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { storedIndexPageKey } from '../../../../src/layers/derived/indexing/stored-index.ts'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { createRetrievalStore } from '../../../../src/layers/derived/storage/retrieval-store.ts'
import { createRetrievalService } from '../../../../src/layers/facade/search/retrieval/service.ts'
import type { RetrievalDocument, RetrievalPorts } from '../../../../src/layers/facade/search/retrieval/types.ts'

const signal = new AbortController().signal
function barrier() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { release, promise }
}
const input = { documentId: 'reader', query: 'needle', mode: 'semantic' as const }

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'pdf-search-catalog-'))
  const data = { model: 'A', enabled: true, scans: true, documentCalls: 0, queryCalls: 0, beforeQuery: undefined as (() => Promise<void>) | undefined }
  const document: RetrievalDocument = { id: 'reader', path: '/work/book.pdf', pageCount: 4,
    contentVersion: '1', sourceDigest: 'source-1', indexContentDigest: 'sha256:' + 'a'.repeat(64) }
  const stores: ReturnType<typeof createRetrievalStore>[] = [], services: ReturnType<typeof createRetrievalService>[] = []
  const open = () => {
    const cache = createRetrievalStore({ directory })
    stores.push(cache)
    const ports: RetrievalPorts = { cache, documents: { snapshot: () => ({ ...document }) },
      contentPolicy: () => ({ indexScanPages: data.scans, indexImageDescriptions: false }),
      pages: { indexIdentity: () => String(data.scans), async read(_session, _id, page) { return { text: `needle page ${page}`, source: 'pdf-text' } } },
      embedding: { select: () => !data.enabled ? undefined : { fingerprint: data.model, modelName: 'Model ' + data.model,
        dimensions: 2, maxBatchSize: 5, async embed(texts, purpose) {
          if (purpose === 'document') data.documentCalls += texts.length
          else { data.queryCalls++; await data.beforeQuery?.() }
          return texts.map(() => [1, 0])
        } } } }
    const service = createRetrievalService(ports)
    services.push(service)
    return { service, cache, inspect: () => service.inspectIndexes('s', input.documentId, signal) }
  }
  t.after(async () => {
    await Promise.all(services.map(service => service.dispose()))
    await Promise.all(stores.map(store => store.dispose()))
    await rm(directory, { recursive: true, force: true })
  })
  return { data, document, directory, open }
}

test('switching models after restarting reuses only accepted matching indexes and can delete an inactive model', async t => {
  const f = await fixture(t), original = f.open()
  assert.deepEqual((await original.inspect()).indexes, [])
  const prepare = { documentId: input.documentId }
  await original.service.prepare('s', prepare)
  const first = await original.service.search('s', input)
  const a = (await original.inspect()).reusableKey!
  assert.ok(a)
  f.data.model = 'B'
  await assert.rejects(original.service.search('s', input), { code: 'pdf/index-not-ready' })
  assert.equal((await original.inspect()).indexes[0]!.reason, 'model-changed')
  await original.service.prepare('s', prepare)
  const b = (await original.inspect()).reusableKey!
  assert.notEqual(a, b)
  const computed = f.data.documentCalls
  await original.service.dispose()
  await original.cache.dispose()
  const reopened = f.open()
  f.data.model = 'A'
  assert.equal((await reopened.service.search('s', input)).indexGeneration, first.indexGeneration)
  assert.equal(f.data.documentCalls, computed)
  f.document.contentVersion = 'annotation save'
  f.document.sourceDigest = 'annotation bytes'
  assert.equal((await reopened.inspect()).reusableKey, a)
  f.document.indexContentDigest = 'sha256:' + 'b'.repeat(64)
  assert.ok((await reopened.inspect()).indexes.every(entry => entry.reason === 'document-changed'))
  f.document.indexContentDigest = 'sha256:' + 'a'.repeat(64)
  f.data.scans = false
  assert.equal((await reopened.inspect()).indexes.find(entry => entry.id === a)?.reason, 'content-settings-changed')
  f.data.scans = true
  await reopened.service.deleteIndex('s', input.documentId, b, signal, async current => { assert.equal(current, a) })
  assert.deepEqual((await reopened.inspect()).indexes.map(row => row.id), [a])
  f.data.enabled = false
  assert.equal((await reopened.inspect()).indexes[0]!.reason, 'engine-unavailable')
  await reopened.service.deleteIndex('s', input.documentId, a, signal)
  assert.deepEqual((await reopened.inspect()).indexes, [])
})

test('a covering range serves only requested pages, missing vectors disable its generation, and other paths cannot delete it', async t => {
  const f = await fixture(t), api = f.open()
  await api.service.prepare('s', { documentId: input.documentId, fromPage: 2, maxPages: 3 })
  const all = await api.inspect()
  assert.equal(all.reusableKey, undefined)
  const id = all.indexes[0]!.id
  const scoped = await api.service.search('s', { ...input, fromPage: 3, maxPages: 1 })
  assert.deepEqual(scoped.scope, { fromPage: 3, toPage: 3 })
  assert.deepEqual(scoped.chunks.map(chunk => chunk.page), [3])
  assert.equal(scoped.coverage.totalChunks, 1)
  await assert.rejects(api.service.search('s', { ...input, fromPage: 1, maxPages: 2 }), { code: 'pdf/index-not-ready' })
  f.document.path = '/work/another.pdf'
  let drained = false
  await assert.rejects(api.service.deleteIndex('s', input.documentId, id, signal, async () => { drained = true }), { code: 'pdf/unknown-index' })
  assert.equal(drained, false)
  f.document.path = '/work/book.pdf'
  const db = new DatabaseSync(join(f.directory, 'records.sqlite'))
  try {
    const row = db.prepare("SELECT key FROM records WHERE json_extract(envelope,'$.payload.encoding') = 'float32-le-base64' LIMIT 1").get()!
    assert.ok(row?.key)
    await api.cache.delete(String(row.key))
  } finally { db.close() }
  assert.equal((await api.inspect()).indexes[0]!.reason, 'damaged')
  await assert.rejects(api.service.search('s', { ...input, fromPage: 3, maxPages: 1 }), { code: 'pdf/index-not-ready' })
  assert.equal(f.data.queryCalls, 1)
  assert.equal(f.data.documentCalls, 3)
})

test('exact legacy recognition registers a pending head without building it and honors an explicit path deletion', async t => {
  const f = await fixture(t), api = f.open()
  delete f.document.indexContentDigest
  const request = { documentId: input.documentId }
  await api.service.prepare('s', request)
  const id = (await api.inspect()).reusableKey!
  const headKey = 'index_head_' + id
  const head = await api.cache.get(headKey) as { active: { id: string }; key: string; version: number }
  await api.cache.set(headKey, { version: 1, key: id, pending: { id: head.active.id } })
  const db = new DatabaseSync(join(f.directory, 'records.sqlite'))
  try { db.prepare('DELETE FROM index_catalog WHERE index_key=?').run(id) } finally { db.close() }
  const calls = f.data.documentCalls
  f.document.sourceDigest = 'different source'
  assert.deepEqual((await api.inspect()).indexes, [])
  f.document.sourceDigest = 'source-1'
  const pending = await api.inspect()
  assert.equal(pending.reusableKey, undefined)
  assert.deepEqual(pending.indexes.map(row => [row.id, row.reason]), [[id, 'incomplete']])
  await assert.rejects(api.service.search('s', input), { code: 'pdf/index-not-ready' })
  assert.equal(f.data.documentCalls, calls)
  await api.service.prepare('s', request)
  f.document.path = '/work/other-copy.pdf'
  assert.equal((await api.inspect()).reusableKey, id)
  f.document.path = '/work/book.pdf'
  await api.service.deleteIndex('s', input.documentId, id, signal)
  assert.deepEqual((await api.inspect()).indexes, [])
  f.document.path = '/work/other-copy.pdf'
  assert.equal((await api.inspect()).reusableKey, id)
})

test('semantic reads keep the last accepted generation during manual rebuild', async t => {
  const f = await fixture(t), reader = f.open(), writer = f.open()
  const request = { documentId: input.documentId }
  await reader.service.prepare('s', request)
  const original = await reader.service.search('s', input)
  const saved = writer.cache.setIndexRecords
  const entered = barrier(), release = barrier()
  writer.cache.setIndexRecords = async (...args) => {
    entered.release()
    await release.promise
    return saved(...args)
  }
  const building = writer.service.prepare('s', { ...request, rebuild: true, rebuildToken: 'new generation' })
  try {
    await entered.promise
    const before = f.data.documentCalls
    assert.equal((await reader.service.search('s', input)).indexGeneration, original.indexGeneration)
    assert.equal(f.data.documentCalls, before)
  } finally { release.release(); await building }
  assert.notEqual((await reader.service.search('s', input)).indexGeneration, original.indexGeneration)
})

test('deletion followed by readmission of an identical shared generation invalidates an in-flight query', async t => {
  const f = await fixture(t), reader = f.open(), manager = f.open()
  delete f.document.indexContentDigest
  const request = { documentId: input.documentId }
  await reader.service.prepare('s', request)
  const original = await reader.service.search('s', input)
  const key = (await reader.inspect()).reusableKey!
  f.document.path = '/work/shared-copy.pdf'
  await manager.service.prepare('s', request)
  f.document.path = '/work/book.pdf'
  const entered = barrier(), release = barrier()
  f.data.beforeQuery = async () => { entered.release(); await release.promise }
  const searching = reader.service.search('s', input)
  const rejected = assert.rejects(searching, { code: 'pdf/stale-reader' })
  try {
    await entered.promise
    await manager.service.deleteIndex('s', input.documentId, key, signal)
    await manager.service.prepare('s', request)
  } finally { release.release(); await rejected }
  f.data.beforeQuery = undefined
  assert.equal((await reader.service.search('s', input)).indexGeneration, original.indexGeneration)
  assert.equal(f.data.documentCalls, 4)
})

test('accepted pages with altered content lose status and search eligibility before query inference', async t => {
  const f = await fixture(t), api = f.open()
  f.data.model = '中文组织/模型:8b'
  await api.service.prepare('s', { documentId: input.documentId })
  const original = await api.inspect()
  assert.equal(original.indexes[0]!.model, 'Model 中文组织/模型:8b')
  const key = original.reusableKey!
  const head = await api.cache.get('index_head_' + key) as { active: { id: string } }
  const page = await api.cache.get(storedIndexPageKey(key, head.active.id, 4)) as { contentKey: string }
  const content = await api.cache.get(page.contentKey) as { text: string }
  // The new envelope checksum is valid but its content-addressed key is not.
  await api.cache.set(page.contentKey, { ...content, text: 'altered page text' })
  const damaged = await api.inspect()
  assert.equal(damaged.reusableKey, undefined)
  assert.equal(damaged.indexes[0]!.reason, 'damaged')
  await assert.rejects(api.service.search('s', { ...input, fromPage: 1, maxPages: 1 }), { code: 'pdf/index-not-ready' })
  assert.equal(f.data.queryCalls, 0)
})

test('invalid page ranges, missing page records mid-search, and deleting during an active rebuild fail or drain safely', async t => {
  const f = await fixture(t), api = f.open()
  await assert.rejects(api.service.inspectIndexes('s', input.documentId, signal, { fromPage: 99 }),
    { code: 'pdf/invalid-page' })
  await api.service.prepare('s', { documentId: input.documentId })
  const id = (await api.inspect()).reusableKey!
  const head = await api.cache.get('index_head_' + id) as { active: { id: string } }

  // Delete a page checkpoint after inspect passes (during query embedding) so storedPages detects the missing page.
  f.data.beforeQuery = async () => {
    await api.cache.delete(storedIndexPageKey(id, head.active.id, 1))
  }
  await assert.rejects(api.service.search('s', input), { code: 'pdf/index-storage-missing' })
  f.data.beforeQuery = undefined

  // Rebuild and pause inside setIndexRecords so deleteIndex aborts and awaits the active indexing job.
  await api.service.prepare('s', { documentId: input.documentId })
  const saved = api.cache.setIndexRecords
  const entered = barrier(), release = barrier()
  api.cache.setIndexRecords = async (...args) => {
    entered.release()
    await release.promise
    return saved(...args)
  }
  const rebuilding = api.service.prepare('s', { documentId: input.documentId, rebuild: true, rebuildToken: 'delete-active' })
  await entered.promise
  const deleting = api.service.deleteIndex('s', input.documentId, id, signal)
  release.release()
  await Promise.all([deleting, assert.rejects(rebuilding, { code: 'pdf/cancelled' })])
  assert.deepEqual((await api.inspect()).indexes, [])
})
