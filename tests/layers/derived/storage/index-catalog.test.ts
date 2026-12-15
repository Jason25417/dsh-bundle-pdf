import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { digest, encodeCachedVector } from '../../../../src/layers/derived/indexing/cache.ts'
import { openIndexHead, openReadyIndexHead, promoteIndexHead } from '../../../../src/layers/derived/indexing/index-head.ts'
import { storedIndexHeadKey, storedIndexPageKey } from '../../../../src/layers/derived/indexing/stored-index.ts'
import { createRetrievalStore, createVolatileIndexStore } from '../../../../src/layers/derived/storage/retrieval-store.ts'

const a = '/workspace/a.pdf', b = '/workspace/b.pdf', key = digest('document')
const range = { fromPage: 1, toPage: 3 }, context = { key, ...range, signal: new AbortController().signal, check() {} }
const meta = (documentPath: string) => ({ documentPath, sourceDigest: 'source', pageCount: 3, ...range, modelName: 'encoder',
  modelFingerprint: digest('encoder configuration'), indexScanPages: true, indexImageDescriptions: false })
async function stores(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'pdf-index-catalog-'))
  const left = createRetrievalStore({ directory }), right = createRetrievalStore({ directory })
  t.after(async () => { await Promise.all([left.dispose(), right.dispose()]); await rm(directory, { recursive: true, force: true }) })
  return { left, right }
}

test('catalog pages are path-scoped, cursor ordered and preserved across storage handles; a lookup only claims exact legacy heads', async t => {
  const { left, right } = await stores(t)
  assert.equal(await openReadyIndexHead(left, { ...context, catalog: meta(a) }), undefined)
  assert.equal(await left.get(storedIndexHeadKey(key)), undefined)
  const pending = { id: randomUUID() }, legacy = { version: 1, key, pending }
  await left.set(storedIndexHeadKey(key), legacy)
  assert.deepEqual(await right.listIndexes(a), [])
  assert.equal(await openReadyIndexHead(right, { ...context, catalog: meta(a) }), undefined)
  assert.deepEqual(await left.get(storedIndexHeadKey(key)), legacy)
  const lower = '0'.repeat(64), upper = 'f'.repeat(64)
  for (const [documentPath, candidate] of [[b, upper], [a, lower]]) {
    const head = await openIndexHead(left, { ...context, key: candidate!, catalog: meta(documentPath!) })
    head.release()
  }
  assert.deepEqual((await right.listIndexes(a, undefined, 1)).map(i => i.key), [lower])
  const [partial] = await right.listIndexes(a, lower, 1)
  assert.ok(partial?.ownerLease)
  assert.deepEqual(partial, { ...meta(a), key, ready: false, ownerLease: partial.ownerLease })
  assert.deepEqual(await right.listIndexes(a, key), [])
  assert.deepEqual((await left.listIndexes(b)).map(i => i.key), [upper])
  await assert.rejects(right.listIndexes(a, '', 0))
  await left.deleteIndex(b, key)
  assert.deepEqual(await right.get(storedIndexHeadKey(key)), legacy)
  await right.clear()
  assert.deepEqual(await left.listIndexes(a), [])
})

test('unlinking one path preserves the shared generation and fences its old writer even after explicit reattachment', async t => {
  const { left, right } = await stores(t)
  const opened = await openIndexHead(left, { ...context, catalog: meta(a) })
  const shared = await openIndexHead(right, { ...context, catalog: meta(b) })
  t.after(() => { opened.release(); shared.release() })
  assert.equal(opened.selected.id, shared.selected.id)
  const owner = { key, documentPath: a, generation: opened.selected.id, ownerLease: opened.ownerLease }
  const vector = encodeCachedVector([1, 0]), record = 'retrieval_' + digest('before publishing')
  await left.setIndexRecords(owner, [[record, vector]])
  await right.deleteIndex(a, key)
  await assert.rejects(left.setIndexRecords(owner, [[record, vector]]), { code: 'pdf/index-storage-stale' })
  await assert.rejects(promoteIndexHead(left, { ...context, ...owner, range }), { code: 'pdf/stale-reader' })
  assert.equal(await openReadyIndexHead(left, { ...context, catalog: meta(a) }), undefined)
  assert.deepEqual(await left.listIndexes(a), [])
  const replacement = await openIndexHead(left, { ...context, catalog: meta(a) })
  replacement.release()
  assert.equal(replacement.selected.id, owner.generation)
  assert.notEqual(replacement.ownerLease, owner.ownerLease)
  await right.deleteIndex(a, key, owner.ownerLease)
  assert.equal((await left.listIndexes(a))[0]?.ownerLease, replacement.ownerLease)
  await assert.rejects(left.getIndexVector(owner, record), { code: 'pdf/index-storage-stale' })
  const active = await promoteIndexHead(left, { ...context, ...owner, ownerLease: replacement.ownerLease, range })
  const rebuilding = await openIndexHead(left, { ...context, rebuildToken: 'new pass', catalog: meta(a) })
  rebuilding.release()
  const read = await openReadyIndexHead(right, { ...context, catalog: meta(b) })
  assert.equal(read?.selected.id, active.active?.id); read!.release()
  await right.deleteIndex(a, key)
  assert.equal(await openReadyIndexHead(left, { ...context, catalog: meta(a) }), undefined)
  assert.deepEqual(await left.get(record), vector)
  await right.deleteIndex(b, key)
  assert.equal(await left.get(record), undefined)
  assert.equal(await left.get(storedIndexHeadKey(key)), undefined)
  assert.equal(await left.commitIndexHead(key, active, active, { catalog: meta(a), claimOnly: true }), false)
})

test('single-index deletion collects unpublished vectors and private checkpoints while respecting legacy and in-flight references', async t => {
  const { left, right } = await stores(t)
  const build = await openIndexHead(left, { ...context, catalog: meta(a) })
  const second = digest('second index'), hold = await openIndexHead(right, { ...context, key: second, catalog: meta(b) })
  t.after(() => { build.release(); hold.release() })
  const ownerA = { key, generation: build.selected.id, documentPath: a, ownerLease: build.ownerLease }
  const ownerB = { key: second, generation: hold.selected.id, documentPath: b, ownerLease: hold.ownerLease }
  const vector = encodeCachedVector([0, 1]), content = { version: 1, source: 'pdf-text', text: 'shared' }
  const text = 'index_content_' + digest(JSON.stringify(content)), privateVector = 'index_vector_' + digest('exclusive')
  const sharedVector = 'retrieval_' + digest('shared'), usedWhileBuilding = 'retrieval_' + digest('reserved')
  const unrelated = 'retrieval_' + digest('OCR page')
  await left.setIndexRecords(ownerA, [[text, content], [privateVector, vector], [sharedVector, vector], [usedWhileBuilding, vector]])
  await left.set(unrelated, content)
  assert.deepEqual(await right.getIndexVector(ownerB, usedWhileBuilding), vector)
  assert.equal(await right.getIndexVector(ownerB, 'retrieval_missing'), undefined)
  const legacy = digest('legacy'), generation = randomUUID()
  await left.set(storedIndexHeadKey(legacy), { version: 1, key: legacy, active: { id: generation } })
  const pageKey = storedIndexPageKey(legacy, generation, 1)
  await left.set(pageKey, { page: 1, generation, contentKey: text, vectorRefs: { item: { key: sharedVector } } })
  const ownPageKey = storedIndexPageKey(key, build.selected.id, 1)
  await left.setIndexRecords(ownerA, [[ownPageKey, { page: 1, generation: build.selected.id, contentKey: text, vectorRefs: {} }]])
  await right.deleteIndex(a, key)
  assert.equal(await left.get(ownPageKey), undefined)
  assert.equal(await left.get(privateVector), undefined)
  for (const kept of [sharedVector, usedWhileBuilding, unrelated, pageKey, text]) assert.equal(await left.has(kept), true)
  await right.deleteIndex(b, second)
  assert.equal(await left.get(usedWhileBuilding), undefined)
  const claimed = await openReadyIndexHead(left, { ...context, key: legacy, catalog: meta(a) })
  claimed!.release()
  await right.deleteIndex(a, legacy)
  for (const dropped of [sharedVector, text, pageKey]) assert.equal(await left.has(dropped), false)
  assert.deepEqual(await left.get(unrelated), content)
  await right.deleteIndex(a, legacy)
})

test('upgrading a v1 database and retiring a legacy checkpoint preserves enough ownership to collect its exclusive vector later', async t => {
  const { left, right } = await stores(t)
  const old = new DatabaseSync(join(left.directory, 'records.sqlite'))
  old.exec('CREATE TABLE records(id TEXT PRIMARY KEY,key TEXT NOT NULL,envelope TEXT NOT NULL,bytes INTEGER NOT NULL); PRAGMA user_version=1')
  old.close()
  const active = { id: randomUUID() }, retired = { id: randomUUID() }, vector = encodeCachedVector([1, 0])
  const page = storedIndexPageKey(key, retired.id, 2), vectorKey = 'retrieval_' + digest('retired')
  await left.setMany([[storedIndexHeadKey(key), { version: 1, key, active, retired: [retired] }], [vectorKey, vector],
    [page, { page: 2, generation: retired.id, vectorRefs: { chunk: { key: vectorKey } } }]])
  const migrated = await openIndexHead(right, { ...context, catalog: meta(a) })
  migrated.release()
  assert.deepEqual(migrated.head.retired, [])
  assert.equal(await left.has(page), false)
  assert.equal(await left.has(vectorKey), true)
  await left.deleteIndex(a, key)
  assert.equal(await right.has(vectorKey), false)
})

test('a failed cleanup rolls back its path, head and cache changes; a corrupt registered head remains deletable', async t => {
  const { left, right } = await stores(t)
  const opened = await openIndexHead(left, { ...context, catalog: meta(a) })
  opened.release()
  const vectorKey = 'index_vector_' + digest('owned'), vector = encodeCachedVector([1, 0])
  await left.setIndexRecords({ generation: opened.selected.id, documentPath: a, key, ownerLease: opened.ownerLease }, [[vectorKey, vector]])
  const control = new DatabaseSync(join(left.directory, 'records.sqlite'))
  try {
    control.exec("CREATE TRIGGER stop_gc BEFORE DELETE ON records WHEN old.key GLOB 'index_vector_*' BEGIN SELECT RAISE(ABORT,'unavailable'); END")
    await assert.rejects(right.deleteIndex(a, key), { code: 'pdf/index-storage-delete-failed' })
    assert.equal((await left.listIndexes(a))[0]?.ownerLease, opened.ownerLease)
    assert.deepEqual(await left.get(vectorKey), vector)
    assert.ok(await left.get(storedIndexHeadKey(key)))
    control.exec('DROP TRIGGER stop_gc')
    await left.set(storedIndexHeadKey(key), { damaged: true })
    await right.deleteIndex(a, key)
    assert.deepEqual(await left.listIndexes(a), [])
    assert.equal(await left.has(vectorKey), false)
    assert.equal(await left.has(storedIndexHeadKey(key)), false)
  } finally { control.close() }
})

test('the volatile catalog charges ownership against its byte limit and rolls back the whole admission when full', async () => {
  const small = createVolatileIndexStore(100), roomy = createVolatileIndexStore(16_384)
  try {
    await assert.rejects(openIndexHead(small, { ...context, catalog: meta(a) }), { code: 'pdf/index-storage-limit' })
    assert.deepEqual(await small.listIndexes(a), [])
    assert.equal(await small.has(storedIndexHeadKey(key)), false)
    const opened = await openIndexHead(roomy, { ...context, catalog: meta(a) })
    opened.release()
    assert.equal((await roomy.listIndexes(a))[0]?.ownerLease, opened.ownerLease)
    await roomy.deleteIndex(a, key, opened.ownerLease)
    assert.deepEqual(await roomy.listIndexes(a), [])
    assert.equal(await roomy.has(storedIndexHeadKey(key)), false)
  } finally { await Promise.all([small.dispose(), roomy.dispose()]) }
})
