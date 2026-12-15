import { createHash } from 'node:crypto'
import { PASSIVE_POLL_TIMEOUT_MS } from '../../../shared/passive-poll.js'
import { indexingRequestSchema, indexingSnapshotSchema, type PdfIndexingSnapshot } from '../../../contracts/indexing.js'
import type { OpenWorkingCopyDocument } from '../../document/working-copy/index.js'
import type { createRetrievalPrefetch } from './retrieval-prefetch.js'
import type { createDocumentIndexes } from './document-indexes.js'

type Prefetch = ReturnType<typeof createRetrievalPrefetch>
const unavailable = () => Object.assign(new Error('PDF indexing is unavailable.'), { code: 'pdf/cancelled' })

/** Session-filtered task control. The transport owns current-agent authorization. */
export function createPdfIndexing(prefetch: Prefetch, ports: {
  documents(): readonly OpenWorkingCopyDocument[]
  enabled(): boolean
  indexes?: Pick<ReturnType<typeof createDocumentIndexes>, 'settings' | 'configure' | 'stage'> & Partial<Pick<ReturnType<typeof createDocumentIndexes>, 'inspectIndexes' | 'deleteIndex'>>
}) {
  const listeners = new Set<() => void>()
  const deletions = new Map<string, number>()
  let engineRevision = 0
  let disposed = false
  const changed = () => {
    for (const listener of [...listeners]) { try { listener() } catch { /* Passive observers. */ } }
  }
  const stop = prefetch.subscribe(changed)
  function snapshot(sessionId: string): PdfIndexingSnapshot {
    if (disposed) throw unavailable()
    const all = ports.documents()
    const open = new Map(all.filter(document => document.sessionId === sessionId).map(document => [document.id, document]))
    const state = prefetch.status()
    // A second Session may change the disk index for the same PDF. Wake its
    // viewers on task transitions, without sending another Session's task data
    // or rescanning vectors on every progress update.
    const paths = new Map(all.map(document => [JSON.stringify([document.sessionId, document.id]), document.path]))
    const transitions = new Map<string, (string | number)[]>()
    for (const task of state.documents) {
      const path = paths.get(JSON.stringify([task.sessionId, task.id]))
      if (path) {
        const values = transitions.get(path) ?? []
        const active = task.state === 'queued' || task.state === 'running'
        values.push(task.occurrence, active ? 'active' : task.state, task.progress ? 1 : 0)
        transitions.set(path, values)
      }
    }
    const documents = ports.indexes ? [...open.values()].map(document => {
      const path = document.path ?? ''
      const cacheRevision = createHash('sha256').update(JSON.stringify([engineRevision, deletions.get(path),
        document.indexContentDigest ?? document.sourceDigest, document.conflict, transitions.get(path)])).digest('hex')
      return { ...ports.indexes!.settings(sessionId, document.id), cacheRevision }
    }) : undefined
    const value = { enabled: documents ? documents.some(value => value.enabled) : ports.enabled(),
      ...(documents ? { documents } : {}), tasks: state.documents.flatMap(task => {
      const document = open.get(task.id)
      if (task.sessionId !== sessionId || !document) return []
      return [{ documentId: task.id, title: (document.title || 'PDF').slice(0, 512),
        occurrence: task.occurrence, state: task.state,
        ...(task.progress ? { progress: task.progress } : {}), ...(task.failureCode ? { failureCode: task.failureCode } : {}) }]
    }) }
    // The revision represents this Session's visible tasks and its open PDFs' caches.
    const revision = createHash('sha256').update(JSON.stringify(value)).digest('hex')
    return indexingSnapshotSchema.parse({ revision, ...value })
  }
  function wait(sessionId: string, revision: string | undefined, signal: AbortSignal): Promise<PdfIndexingSnapshot> {
    signal.throwIfAborted()
    const current = snapshot(sessionId)
    if (!revision || current.revision !== revision) return Promise.resolve(current)
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>
      const cleanup = () => { clearTimeout(timer); listeners.delete(update); signal.removeEventListener('abort', abort) }
      const update = (timeout = false) => {
        try {
          const value = snapshot(sessionId)
          if (!timeout && value.revision === revision) return
          cleanup(); resolve(value)
        } catch (error) { cleanup(); reject(error) }
      }
      const abort = () => { cleanup(); reject(signal.reason ?? unavailable()) }
      listeners.add(update)
      timer = setTimeout(() => update(true), PASSIVE_POLL_TIMEOUT_MS)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort(); else update()
    })
  }
  return {
    snapshot,
    changed() {
      const paths = new Set(ports.documents().map(document => document.path))
      for (const path of deletions.keys()) if (!paths.has(path)) deletions.delete(path)
      changed()
    },
    inventoryChanged() { engineRevision++; changed() },
    async dispatch(sessionId: string, input: unknown, signal: AbortSignal): Promise<PdfIndexingSnapshot> {
      const request = indexingRequestSchema.parse(input)
      signal.throwIfAborted()
      if (request.sessionId !== sessionId) throw Object.assign(new Error('Session identity mismatch.'), { code: 'pdf/session-mismatch' })
      if (request.action === 'status') return wait(sessionId, request.revision, signal)
      if (disposed) throw unavailable()
      const document = ports.documents().find(value => value.sessionId === sessionId && value.id === request.documentId)
      if (!document) {
        throw Object.assign(new Error('Open this PDF before controlling its index.'), { code: 'pdf/unknown-document' })
      }
      if (request.action === 'inspect' || request.action === 'delete') {
        const indexes = ports.indexes
        if (!indexes?.inspectIndexes) throw unavailable()
        if (request.action === 'delete') {
          if (!indexes.deleteIndex) throw unavailable()
          let unlock: (() => void) | undefined
          try {
            await indexes.deleteIndex(sessionId, request.documentId, request.indexId, signal, async currentKey => {
              unlock = await prefetch.beginDelete(document, request.indexId, currentKey === request.indexId)
            })
            if (document.path) deletions.set(document.path, (deletions.get(document.path) ?? 0) + 1)
            changed()
          } finally { unlock?.() }
        }
        const { indexes: rows, currentKey, unavailableReason } = await indexes.inspectIndexes(sessionId, request.documentId, signal)
        return { ...snapshot(sessionId), inventory: { indexes: rows, currentKey, unavailableReason } }
      }
      if (request.action === 'configure' || request.action === 'defaults') {
        if (!ports.indexes) throw unavailable()
        await ports.indexes.configure(sessionId, request.documentId, request.revision,
          request.action === 'configure' ? request.policy : undefined)
        prefetch.refresh(); changed()
      }
      else if (request.action === 'start') {
        await ports.indexes?.stage(sessionId, request.documentId)
        if (!ports.indexes || ports.indexes.settings(sessionId, request.documentId).enabled) prefetch.start(sessionId, request.documentId)
      }
      // Resume unfinished work for the current document and engine binding.
      else if (request.action === 'resume') prefetch.resumeTask(sessionId, request.documentId)
      else if (request.action === 'rebuild') {
        await ports.indexes?.stage(sessionId, request.documentId, true)
        prefetch.rebuild(sessionId, request.documentId)
      }
      else prefetch.cancel(sessionId, request.documentId)
      return snapshot(sessionId)
    },
    dispose() { if (disposed) return; disposed = true; stop(); changed(); listeners.clear() },
  }
}
