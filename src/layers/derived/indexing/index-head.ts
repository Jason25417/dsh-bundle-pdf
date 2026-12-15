import { randomUUID } from 'node:crypto'
import { isIndexGenerationRetained, retainIndexGeneration, withIndexTransaction } from './index-transaction.js'
import { readIndexHead, storedIndexHeadKey, storedIndexPageKey, type StoredIndexGeneration, type StoredIndexHead } from './stored-index.js'
import type { RetrievalCache, StoredIndexCatalogMetadata } from './types.js'

interface IndexHeadContext {
  key: string
  catalog?: StoredIndexCatalogMetadata
  documentPath?: string
  ownerLease?: string
  signal: AbortSignal
  check(): void
  onFailure?(error: unknown): void
}
interface IndexRange { fromPage: number; toPage: number }
const fail = (code: string, message: string) => Object.assign(new Error(message), { code })
const corrupt = (error: unknown) => !!error && typeof error === 'object' && 'code' in error && error.code === 'pdf/index-storage-corrupt'
const check = (context: IndexHeadContext) => { context.signal.throwIfAborted(); context.check() }

async function publishHead(storage: RetrievalCache, previous: StoredIndexHead | undefined, next: StoredIndexHead,
  context: IndexHeadContext, repair = false): Promise<string | undefined> {
  if (storage.commitIndexHead) {
    const changed = await storage.commitIndexHead(context.key, previous, next, {
      catalog: context.catalog, documentPath: context.documentPath, ownerLease: context.ownerLease, repair,
    })
    if (!changed) throw fail('pdf/stale-reader', 'PDF index changed while publishing. Retry with its current generation.')
    return typeof changed === 'string' ? changed : undefined
  } else if (previous !== next) await storage.set(storedIndexHeadKey(context.key), next)
}

/** A read can claim an exact legacy head, including a resumable one. It never
 * starts a generation, collects retired pages, or promotes a partial snapshot. */
export async function openReadyIndexHead(storage: RetrievalCache, options: IndexHeadContext) {
  let release: (() => void) | undefined
  try {
    return await withIndexTransaction(storage, options.key, options.signal, async () => {
      const head = await readIndexHead(storage, options.key)
      check(options)
      if (!head) return
      let ownerLease: string | undefined
      if ((options.catalog || options.documentPath) && storage.commitIndexHead) {
        const accepted = await storage.commitIndexHead(options.key, head, head, { catalog: options.catalog, claimOnly: true,
          documentPath: options.documentPath, ownerLease: options.ownerLease })
        if (!accepted) return
        if (typeof accepted === 'string') ownerLease = accepted
        check(options)
      }
      if (!head.active) return
      release = retainIndexGeneration(storage, options.key, head.active.id)
      return { head, selected: head.active, created: false as const, ownerLease, release }
    })
  } catch (error) { release?.(); throw error }
}

/** Cleanup never changes admission or query outcomes; failed deletions retain
 * their durable marker so a later open can finish the same collection. */
async function collectRetired(storage: RetrievalCache, head: StoredIndexHead, range: IndexRange,
  context: IndexHeadContext): Promise<StoredIndexHead> {
  if (!storage.delete || !head.retired?.length) return head
  const referenced = new Set([head.active?.id, head.pending?.id, ...(head.seeds ?? []).map(seed => seed.id)])
  const remaining: NonNullable<StoredIndexHead['retired']> = []
  for (const retired of head.retired) {
    if (referenced.has(retired.id) || isIndexGenerationRetained(storage, head.key, retired.id)) {
      remaining.push(retired); continue
    }
    try {
      for (let page = range.fromPage; page <= range.toPage; page++) {
        check(context)
        if (storage.deleteIndexPage) await storage.deleteIndexPage(head.key, retired.id, page)
        else await storage.delete(storedIndexPageKey(head.key, retired.id, page))
      }
      check(context)
    } catch (error) {
      check(context)
      remaining.push(retired)
      try { void Promise.resolve(context.onFailure?.(error)).catch(() => {}) } catch { /* Cleanup is passive. */ }
    }
  }
  if (remaining.length === head.retired.length) return head
  const next: StoredIndexHead = { ...head, retired: remaining }
  try { await publishHead(storage, head, next, { ...context, catalog: undefined }) } catch { return head }
  check(context)
  return next
}

/** Read/select/publish and pin atomically across runtimes sharing this store. */
export async function openIndexHead(storage: RetrievalCache, options: IndexHeadContext & IndexRange & {
  preferReady?: boolean
  rebuildToken?: string
}): Promise<{ head: StoredIndexHead; selected: StoredIndexGeneration; created: boolean; ownerLease?: string; release(): void }> {
  let release: (() => void) | undefined
  try {
    return await withIndexTransaction(storage, options.key, options.signal, async () => {
      let head: StoredIndexHead | undefined
      let created = false, repair = false
      try { head = await readIndexHead(storage, options.key) } catch (error) {
        if (!options.rebuildToken || !corrupt(error)) throw error
        repair = true
      }
      check(options)
      const previous = head && await collectRetired(storage, head, options, options)
      head = previous ?? { version: 1, key: options.key }
      if (options.rebuildToken && head.pending?.rebuildToken !== options.rebuildToken && head.active?.rebuildToken !== options.rebuildToken) {
        created = true
        const candidates = [head.active, head.pending, ...(head.seeds ?? [])].filter(value => value !== undefined)
          .filter((value, index, all) => all.findIndex(other => other.id === value.id) === index)
        const seeds = candidates.slice(0, 8)
        const retired = [...(head.retired ?? []), ...candidates.slice(8)]
          .filter((value, index, all) => all.findIndex(other => other.id === value.id) === index)
        if (retired.length > 1024) throw fail('pdf/index-storage-limit', 'Too many retired index generations remain. Clear derived caches after resolving storage errors.')
        head = { ...head, ...(seeds.length ? { seeds } : {}), ...(retired.length ? { retired } : {}),
          pending: { id: randomUUID(), rebuildToken: options.rebuildToken } }
      }
      let selected = options.preferReady ? head.active ?? head.pending : head.pending ?? head.active
      if (!selected) {
        created = true
        selected = { id: randomUUID() }; head = { ...head, pending: selected }
      }
      const ownerLease = created || options.catalog ? await publishHead(storage, previous, head, options, repair) : undefined
      check(options)
      release = retainIndexGeneration(storage, options.key, selected.id)
      return { head, selected, created, ownerLease, release }
    })
  } catch (error) { release?.(); throw error }
}

/** Publish a completed snapshot without erasing a newer resumable generation. */
export function promoteIndexHead(storage: RetrievalCache, options: IndexHeadContext & {
  generation: string
  range: IndexRange
}): Promise<StoredIndexHead> {
  return withIndexTransaction(storage, options.key, options.signal, async () => {
    const head = await readIndexHead(storage, options.key)
    check(options)
    if (head?.active?.id === options.generation) {
      if (options.documentPath) await publishHead(storage, head, head, options)
      return head
    }
    const complete = head?.pending?.id === options.generation ? head.pending
      : head?.seeds?.find(seed => seed.id === options.generation)
    if (!head || !complete) throw fail('pdf/stale-reader', 'PDF index generation was replaced while building.')
    const pending = head.pending?.id !== options.generation ? head.pending : undefined
    const referenced = new Set([complete.id, pending?.id, ...(pending ? head.seeds ?? [] : []).map(seed => seed.id)])
    const retired = [...(head.retired ?? []), head.active, head.pending, ...(head.seeds ?? [])]
      .filter((value): value is NonNullable<typeof value> => value !== undefined).filter(value => !referenced.has(value.id))
      .filter((value, position, all) => all.findIndex(other => other.id === value.id) === position)
    if (retired.length > 1024) throw fail('pdf/index-storage-limit', 'Too many retired index generations remain. Clear derived caches after resolving storage errors.')
    const accepted: StoredIndexHead = { version: 1, key: options.key, active: complete,
      ...(retired.length ? { retired } : {}),
      ...(pending ? { pending, ...(head.seeds ? { seeds: head.seeds } : {}) } : {}) }
    await publishHead(storage, head, accepted, options)
    check(options)
    return collectRetired(storage, accepted, options.range, options)
  })
}
