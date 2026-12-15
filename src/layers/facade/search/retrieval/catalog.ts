import type { PdfCachedIndex, PdfDocumentIndexPolicy } from '../../../../contracts/indexing.js'
import { digest, RETRIEVAL_EXTRACTION_VERSION } from '../../../derived/indexing/cache.js'
import { RETRIEVAL_TEXT_VERSION } from '../../../derived/content/retrieval/text.js'
import { openReadyIndexHead } from '../../../derived/indexing/index-head.js'
import { readIndexHead, readIndexPage, readIndexSummary, summarizeIndexPage } from '../../../derived/indexing/stored-index.js'
import type { RetrievalCache, StoredIndexCatalogEntry, StoredIndexCatalogMetadata } from '../../../derived/indexing/types.js'
import type { RetrievalBinding } from './shared-source.js'
import type { RetrievalEmbedding, RetrievalInventory } from './types.js'

export interface IndexRange { fromPage: number; toPage: number }
export const chunkCharacters = (provider?: Pick<RetrievalEmbedding, 'maxInputCharacters'>) =>
  Math.min(1200, provider?.maxInputCharacters ?? 1200)

export function indexRange(pageCount: number, fromPage: number, maxPages?: number): IndexRange {
  if (!Number.isSafeInteger(pageCount) || pageCount < fromPage) {
    throw Object.assign(new Error('Requested page is outside the PDF'), { code: 'pdf/invalid-page' })
  }
  return { fromPage, toPage: Math.min(pageCount, fromPage + (maxPages ?? pageCount) - 1) }
}

export function persistentIndexKey(binding: RetrievalBinding, range: IndexRange): string {
  const { document, provider } = binding
  const contentKey = document.indexContentDigest
    ? ['disk-index-v2-content', document.path, document.indexContentDigest] : ['disk-index-v1', document.sourceDigest]
  return digest(JSON.stringify([...contentKey, document.pageCount, range.fromPage, range.toPage,
    provider?.documentFingerprint ?? provider?.fingerprint ?? 'lexical', RETRIEVAL_EXTRACTION_VERSION,
    RETRIEVAL_TEXT_VERSION, chunkCharacters(provider), binding.indexExtractionIdentity ?? binding.extractionIdentity]))
}

export function catalogMetadata(binding: RetrievalBinding, range: IndexRange, policy: PdfDocumentIndexPolicy): StoredIndexCatalogMetadata {
  const { document, provider } = binding
  const model = provider?.modelName
  const modelName = model && model.length <= 512 && /^[\p{L}\p{N}][\p{L}\p{N}._+ -]*(?:[/:][\p{L}\p{N}._+ -]+)*$/u.test(model)
    ? model : 'Embedding model'
  return { documentPath: document.path, sourceDigest: document.sourceDigest,
    ...(document.indexContentDigest ? { indexContentDigest: document.indexContentDigest } : {}),
    pageCount: document.pageCount, fromPage: range.fromPage, toPage: range.toPage, ...policy, modelName,
    modelFingerprint: digest(provider?.documentFingerprint ?? provider?.fingerprint ?? 'lexical') }
}

export async function readCatalog(storage: RetrievalCache, binding: RetrievalBinding, scope: IndexRange,
  policy: PdfDocumentIndexPolicy, available: boolean, check: () => void) {
  const { document, provider, signal } = binding
  const entries = new Map<string, StoredIndexCatalogEntry>()
  async function listEntries() {
    if (!storage.listIndexes) return
    entries.clear()
    let after: string | undefined
    for (;;) {
      const page = await storage.listIndexes(document.path, after, 100)
      check()
      for (const entry of page) if (entry.documentPath === document.path) entries.set(entry.key, entry)
      if (page.length < 100) break
      after = page[page.length - 1]!.key
    }
  }
  await listEntries()
  const whole = { fromPage: 1, toPage: document.pageCount }
  const currentKey = provider ? persistentIndexKey(binding, whole) : undefined
  // An unregistered old head has no discoverable owner or scope. Only probe keys
  // derived from this authorized source and its exact extraction/model binding.
  if (provider && available) {
    const candidates = new Map([whole, scope].map(range => [persistentIndexKey(binding, range), range]))
    let probed = false
    for (const [key, range] of candidates) {
      if (entries.has(key)) continue
      const catalog = catalogMetadata(binding, range, policy)
      try {
        const claimed = await openReadyIndexHead(storage, { key, signal, check, catalog })
        claimed?.release()
        if (storage.listIndexes) { probed = true; continue }
        // Simple key-value stores have no catalog or per-path deletion.
        const head = await readIndexHead(storage, key)
        if (head) entries.set(key, { ...catalog, key, ready: !!head.active })
      } catch (error) {
        check()
        if ((error as { code?: string })?.code !== 'pdf/index-storage-corrupt') throw error
      }
    }
    if (probed) await listEntries()
  }
  check()
  return { entries, currentKey }
}

export async function inspectRetrievalIndexes(storage: RetrievalCache, binding: RetrievalBinding, scope: IndexRange,
  policy: PdfDocumentIndexPolicy, available: boolean, check: () => void): Promise<RetrievalInventory> {
  const { document, provider, signal } = binding
  const { entries, currentKey } = await readCatalog(storage, binding, scope, policy, available, check)
  const result: RetrievalInventory = { indexes: [], ...(currentKey ? { currentKey } : {}),
    ...(!available ? { unavailableReason: 'engine-unavailable' as const } : {}) }
  let smallest = Infinity
  for (const entry of entries.values()) {
    const row: PdfCachedIndex = { id: entry.key, model: entry.modelName, fromPage: entry.fromPage, toPage: entry.toPage,
      policy: { indexScanPages: entry.indexScanPages, indexImageDescriptions: entry.indexImageDescriptions },
      state: 'incompatible', reason: 'document-changed' }
    result.indexes.push(row)
    if (entry.pageCount !== document.pageCount || (entry.indexContentDigest !== undefined
      ? entry.indexContentDigest !== document.indexContentDigest : entry.sourceDigest !== document.sourceDigest)) continue
    if (!available || !provider) { row.state = 'unavailable'; row.reason = 'engine-unavailable'; continue }
    const metadata = catalogMetadata(binding, entry, policy)
    if (entry.modelFingerprint !== metadata.modelFingerprint) { row.reason = 'model-changed'; continue }
    if (persistentIndexKey(binding, entry) !== entry.key || entry.indexScanPages !== policy.indexScanPages
      || entry.indexImageDescriptions !== policy.indexImageDescriptions) { row.reason = 'content-settings-changed'; continue }
    let release: (() => void) | undefined
    try {
      const head = await readIndexHead(storage, entry.key)
      check()
      if (!head) { row.state = 'damaged'; row.reason = 'damaged'; continue }
      const selected = await openReadyIndexHead(storage, { key: entry.key, signal, check, catalog: metadata })
      release = selected?.release
      const generation = selected?.selected ?? head.pending
      let indexed = 0, embedded = 0, complete = !!selected
      if (generation) for (let page = entry.fromPage; page <= entry.toPage; page++) {
        const args = [storage, entry.key, generation.id, page, provider.dimensions, chunkCharacters(provider)] as const
        // Status and search must reject the same damage, even on a store whose
        // cheap content existence probe does not verify the text or its digest.
        const loaded = selected && await readIndexPage(...args)
        const summary = selected ? loaded && summarizeIndexPage(loaded.record, loaded.chunks, loaded.vectors.size)
          : await readIndexSummary(...args)
        check()
        if (!summary) { complete = false; continue }
        indexed++; embedded += summary.embedded
        if (summary.failure || summary.chunks !== summary.embedded) complete = false
      }
      row.indexedPages = indexed; row.embeddedChunks = embedded
      if (complete) {
        row.state = 'reusable'; row.reason = 'ready'
        const size = entry.toPage - entry.fromPage + 1
        if (size < smallest && entry.fromPage <= scope.fromPage && entry.toPage >= scope.toPage) {
          result.reusableKey = entry.key
          smallest = size
        }
      } else if (selected) { row.state = 'damaged'; row.reason = 'damaged' }
      else { row.state = 'incomplete'; row.reason = 'incomplete' }
    } catch (error) {
      check()
      const code = (error as { code?: string })?.code
      if (code !== 'pdf/index-storage-corrupt' && code !== 'pdf/index-storage-missing') throw error
      row.state = 'damaged'; row.reason = 'damaged'
    } finally { release?.() }
  }
  check()
  return result
}
