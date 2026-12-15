import type { OpenWorkingCopyDocument } from '../../document/working-copy/index.js'
import type { RetrievalProgress } from '../search/retrieval/types.js'
import { indexingProgressSchema } from '../../../contracts/indexing.js'
import type { PrefetchDiagnosticEvent, IndexingCancellationReason } from './indexing-diagnostics.js'

export interface RetrievalPrefetchDocument extends Pick<OpenWorkingCopyDocument,
  'sessionId' | 'id' | 'path' | 'contentVersion' | 'sourceDigest' | 'indexContentDigest' | 'conflict'> {}
export interface RetrievalPrefetchStatus {
  revision: string
  state: 'idle' | 'running' | 'suspended' | 'disposed'
  failureCode?: string
  documents: Array<{ sessionId: string; id: string; contentVersion: string;
    occurrence: number; state: 'queued' | 'running' | 'ready' | 'failed' | 'cancelled';
    progress?: RetrievalProgress; failureCode?: string }>
}
interface Entry {
  document: RetrievalPrefetchDocument
  signature: string
  selectionIdentity: string
  occurrence: number
  state: 'queued' | 'running' | 'ready' | 'failed' | 'cancelled'
  progress?: RetrievalProgress
  failureCode?: string
  rebuild?: boolean
  bindingId?: string
  started?: boolean
  lastServed?: number
  indexKey?: string
  boost?: boolean
}
interface Running { entry: Entry; controller: AbortController; promise: Promise<void> }
interface Ports {
  /** Only real UI/model owners belong here; indexing leases are not owners. */
  documents(): readonly RetrievalPrefetchDocument[]
  /** A stable saved binding/registration identity, not mutable discovery metadata. */
  selection(document: RetrievalPrefetchDocument): { identity: string; bindingId?: string } | undefined
  prepare(sessionId: string, input: { documentId: string; rebuild?: boolean; bindingId?: string; onIndexKey?(key: string): void }, signal: AbortSignal,
    onProgress?: (progress: RetrievalProgress) => void): Promise<void>
  /** A cooperative quantum: false preserves this occurrence and requeues it. */
  prepareSlice?(sessionId: string, input: { documentId: string; rebuild?: boolean; bindingId?: string; onIndexKey?(key: string): void }, signal: AbortSignal,
    onProgress?: (progress: RetrievalProgress) => void, occurrence?: object): Promise<boolean>
  subscribe?(listener: () => void): () => void
  onChange?(status: RetrievalPrefetchStatus): void
  onDiagnostic?(event: PrefetchDiagnosticEvent): void
  maxDocuments?: number
}

const documentKey = (document: RetrievalPrefetchDocument) => JSON.stringify([document.sessionId, document.id])
const signatureFor = (identity: string, document: RetrievalPrefetchDocument) => JSON.stringify([
  identity, document.sessionId, document.id, document.path, document.contentVersion, document.sourceDigest, document.indexContentDigest,
])
const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code }) }
const failureCode = (error: unknown): string => {
  const value = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  return typeof value === 'string' && /^[a-zA-Z0-9/_.:-]{1,128}$/.test(value) ? value : 'pdf/retrieval-prefetch-failed'
}

/** One owner-aware lane rotates durable quanta; foreground queries share its index. */
export function createRetrievalPrefetch(ports: Ports) {
  const maximum = ports.maxDocuments ?? 64
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 1024) throw new RangeError('Invalid background indexing document limit')
  const entries = new Map<string, Entry>()
  const listeners = new Set<() => void>()
  const deleting = new Map<string, (document: RetrievalPrefetchDocument) => boolean>()
  let running: Running | undefined
  let disposal: Promise<void> | undefined
  let scheduled = false, suspended = false, disposed = false
  let lastFailure: string | undefined
  let revision = crypto.randomUUID(), occurrence = 0
  let served = 0, priorityBurst = 0

  function snapshot(): Omit<RetrievalPrefetchStatus, 'revision'> {
    return { state: disposed ? 'disposed' : suspended ? 'suspended' : running ? 'running' : 'idle',
      ...(lastFailure ? { failureCode: lastFailure } : {}),
      documents: [...entries.values()].map(entry => ({ sessionId: entry.document.sessionId, id: entry.document.id,
        contentVersion: entry.document.contentVersion, occurrence: entry.occurrence, state: entry.state,
        ...(entry.progress ? { progress: { ...entry.progress } } : {}),
        ...(entry.failureCode ? { failureCode: entry.failureCode } : {}) })) }
  }
  let visibleSignature = JSON.stringify(snapshot())
  function status(): RetrievalPrefetchStatus { return { revision, ...snapshot() } }
  function observe(callback: () => unknown): void {
    try { void Promise.resolve(callback()).catch(() => undefined) } catch { /* Passive task observers do not own execution. */ }
  }
  function diagnostic(entry: Entry, event: PrefetchDiagnosticEvent['event'], error?: unknown, reason?: IndexingCancellationReason): void {
    if (ports.onDiagnostic) observe(() => ports.onDiagnostic!({ sessionId: entry.document.sessionId,
      documentId: entry.document.id, occurrence: entry.occurrence, event,
      ...(entry.progress ? { progress: { ...entry.progress } } : {}),
      ...(error !== undefined ? { error } : {}), ...(reason ? { reason } : {}) }))
  }
  function cancelEntry(entry: Entry, reason: IndexingCancellationReason): void {
    if (entry.state !== 'queued' && entry.state !== 'running') return
    entry.state = 'cancelled'; diagnostic(entry, 'cancelled', undefined, reason)
  }
  function notify(): void {
    const next = JSON.stringify(snapshot())
    if (next === visibleSignature) return
    visibleSignature = next; revision = crypto.randomUUID()
    if (ports.onChange) observe(() => ports.onChange!(status()))
    for (const listener of [...listeners]) observe(listener)
  }
  function refresh(): void {
    if (disposed || scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (disposed || suspended) return
      try { reconcile() } catch (error) {
        lastFailure = failureCode(error)
        for (const entry of entries.values()) cancelEntry(entry, 'configuration')
        entries.clear(); running?.controller.abort()
        notify()
      }
    })
  }
  function run(entry: Entry): void {
    entry.state = 'running'
    entry.lastServed = ++served
    entry.boost = false
    const controller = new AbortController()
    const task: Running = { entry, controller, promise: Promise.resolve() }
    // Register the task before invoking the port. Opening a file never awaits
    // model work, and synchronous observers cannot start a second background lane.
    running = task
    let yielded = false
    const computedBeforeSlice = ports.prepareSlice ? entry.progress?.computedChunks ?? 0 : 0
    task.promise = Promise.resolve().then(async () => {
      controller.signal.throwIfAborted()
      const input = { documentId: entry.document.id,
        onIndexKey(key: string) {
          controller.signal.throwIfAborted()
          if (deleting.has(JSON.stringify([entry.document.path, key]))) fail('pdf/retrieval-busy', 'This PDF index is being deleted.')
          entry.indexKey = key
        },
        ...(entry.bindingId ? { bindingId: entry.bindingId } : {}),
        ...(entry.rebuild ? { rebuild: true } : {}) }
      const progress = (progress: RetrievalProgress) => {
        if (running !== task || controller.signal.aborted || entries.get(documentKey(entry.document)) !== entry || entry.state !== 'running') return
        const parsed = indexingProgressSchema.safeParse(progress)
        if (!parsed.success) return
        const computed = parsed.data.computedChunks
        // Core reports work done by this quantum. The visible occurrence spans
        // all of its quanta, so prior work cannot become a cache hit at resume.
        const totalComputed = Math.min(parsed.data.embeddedChunks, computedBeforeSlice + (computed ?? 0))
        entry.progress = ports.prepareSlice && computed !== undefined
          ? { ...parsed.data, computedChunks: totalComputed, reusedChunks: parsed.data.embeddedChunks - totalComputed }
          : parsed.data
        diagnostic(entry, 'progress')
        notify()
      }
      const complete = ports.prepareSlice
        ? await ports.prepareSlice(entry.document.sessionId, input, controller.signal, progress, entry)
        : await ports.prepare(entry.document.sessionId, input, controller.signal, progress).then(() => true)
      controller.signal.throwIfAborted()
      if (entries.get(documentKey(entry.document)) === entry) {
        if (complete) { entry.state = 'ready'; diagnostic(entry, 'ready') }
        else { entry.state = 'queued'; yielded = true }
      }
    }).catch(error => {
      if (!controller.signal.aborted && entries.get(documentKey(entry.document)) === entry) {
        entry.state = 'failed'; entry.failureCode = failureCode(error)
        diagnostic(entry, 'failed', error)
      }
    }).finally(() => {
      if (running === task) running = undefined
      notify()
      // A fully cached slice can settle synchronously. Yield the event loop
      // between incomplete quanta, even with a single document, so cancellation
      // and Reader input remain observable instead of a microtask-only loop.
      if (yielded) setImmediate(refresh)
      else refresh()
    })
    if (!entry.started) { entry.started = true; diagnostic(entry, 'started') }
    notify()
  }
  function reconcile(): void {
    const owned = new Map(ports.documents().map(document => [documentKey(document), document]))
    lastFailure = undefined
    for (const [key, entry] of entries) {
      const document = owned.get(key)
      const selection = document && !document.conflict ? ports.selection(document) : undefined
      const next = document && selection ? { document, signature: signatureFor(selection.identity, document),
        selectionIdentity: selection.identity } : undefined
      if (next?.signature === entry.signature) continue
      // A completed index depends on verified page content and the current engine binding. Only
      // in-flight work is bound to the exact saved bytes it started reading.
      if (entry.state === 'ready' && next && entry.document.path && entry.document.path === next.document.path
        && entry.document.contentVersion === next.document.contentVersion && entry.selectionIdentity === next.selectionIdentity
        && entry.document.indexContentDigest && entry.document.indexContentDigest === next.document.indexContentDigest) {
        entry.document = next.document
        entry.signature = next.signature
        continue
      }
      cancelEntry(entry, next ? 'replaced' : owned.has(key) ? 'configuration' : 'closed')
      entries.delete(key)
      if (running?.entry === entry) running.controller.abort()
    }
    if (!running) {
      const queued = [...entries.values()].filter(entry => entry.state === 'queued')
      const boosted = queued.findLast(entry => entry.boost)
      // Explicit requests receive a bounded fast lane, then oldest-turn work
      // runs. A stream of clicks cannot starve previously admitted documents.
      const fast = boosted && queued.length > 1 && priorityBurst < 2
      const next = fast ? boosted : queued.sort((a, b) => (a.lastServed ?? 0) - (b.lastServed ?? 0))[0]
      if (fast) priorityBurst++; else priorityBurst = 0
      if (next) { run(next); return }
    }
    notify()
  }
  const unsubscribe = ports.subscribe?.(refresh) ?? (() => {})
  function ownedDocument(sessionId: string, id: string): RetrievalPrefetchDocument {
    if (disposed) fail('pdf/cancelled', 'PDF indexing is unloading.')
    const document = ports.documents().find(document => document.sessionId === sessionId && document.id === id)
    if (!document) return fail('pdf/unknown-document', 'PDF indexing requires an open document in this session.')
    return document
  }
  function enqueue(sessionId: string, id: string, rebuild: boolean, resume = false): void {
    const document = ownedDocument(sessionId, id)
    if (suspended) fail('pdf/retrieval-busy', 'PDF indexes are being reset. Retry shortly.')
    if (document.conflict) fail('pdf/stale-reader', 'Resolve the PDF source conflict before indexing.')
    if ([...deleting.values()].some(matches => matches(document))) fail('pdf/retrieval-busy', 'This PDF index is being deleted.')
    const key = documentKey(document), previous = entries.get(key)
    if (resume && (!previous || previous.state === 'ready')) {
      fail('pdf/index-resume-unavailable', 'There is no interrupted PDF indexing task to resume. Start an index update instead.')
    }
    let selection: { identity: string; bindingId?: string } | undefined
    try { selection = ports.selection(document) } catch {
      if (resume) fail('pdf/index-settings-changed', 'The interrupted PDF index configuration is no longer available. Start an explicit index update.')
      fail('pdf/retrieval-engine-unavailable', 'Configure an available semantic search engine before indexing.')
    }
    if (!selection) {
      if (resume) fail('pdf/index-settings-changed', 'The interrupted PDF index configuration is no longer available. Start an explicit index update.')
      return fail('pdf/retrieval-engine-unavailable', 'Enable semantic search before indexing.')
    }
    const signature = signatureFor(selection.identity, document)
    if (resume && (previous!.signature !== signature || previous!.bindingId !== selection.bindingId)) {
      fail('pdf/index-settings-changed', 'The PDF source or indexing configuration changed. Start an explicit index update instead of resuming the old task.')
    }
    if (previous?.signature === signature && (rebuild
      ? previous.rebuild && ['queued', 'running'].includes(previous.state)
      : ['queued', 'running', 'ready'].includes(previous.state))) {
      if (previous.state === 'queued') { previous.boost = true; reconcile() }
      return
    }
    if (!previous && entries.size >= maximum) {
      const finished = [...entries].find(([, value]) => value.state !== 'queued' && value.state !== 'running')
      if (!finished) return fail('pdf/retrieval-busy', 'The PDF indexing queue is full. Retry after a task finishes.')
      entries.delete(finished[0])
    }
    if (previous) cancelEntry(previous, 'replaced')
    const interrupted = resume ? previous : undefined
    const restoredProgress: RetrievalProgress | undefined = interrupted?.progress ? { ...interrupted.progress, phase: 'restoring',
      ...(interrupted.progress.computedChunks !== undefined ? { computedChunks: 0, reusedChunks: interrupted.progress.embeddedChunks } : {}) } : undefined
    const entry: Entry = { document: { ...document }, signature, selectionIdentity: selection.identity,
      occurrence: ++occurrence, state: 'queued', boost: true,
      ...(selection.bindingId ? { bindingId: selection.bindingId } : {}),
      ...(rebuild || interrupted?.rebuild ? { rebuild: true } : {}),
      ...(restoredProgress ? { progress: restoredProgress } : {}) }
    entries.set(key, entry); diagnostic(entry, 'queued')
    if (running && running.entry === previous) running.controller.abort()
    reconcile()
  }
  refresh()
  return {
    refresh,
    status,
    subscribe(listener: () => void): () => void {
      if (disposed) return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    start(sessionId: string, id: string): void {
      enqueue(sessionId, id, false)
    },
    /** Resume unfinished cache work for the current selection. */
    resumeTask(sessionId: string, id: string): void {
      enqueue(sessionId, id, false, true)
    },
    rebuild(sessionId: string, id: string): void {
      enqueue(sessionId, id, true)
    },
    cancel(sessionId: string, id: string): void {
      ownedDocument(sessionId, id)
      const entry = entries.get(JSON.stringify([sessionId, id]))
      if (!entry || ['ready', 'failed', 'cancelled'].includes(entry.state)) return
      cancelEntry(entry, 'user')
      if (running?.entry === entry) running.controller.abort()
      notify()
    },
    async beginDelete(document: RetrievalPrefetchDocument, indexKey: string, current: boolean): Promise<() => void> {
      const deletion = JSON.stringify([document.path, indexKey])
      if (deleting.has(deletion)) fail('pdf/retrieval-busy', 'This PDF index is already being deleted.')
      const matches = (owner: RetrievalPrefetchDocument) => current && owner.path === document.path
        && (owner.indexContentDigest ?? owner.sourceDigest) === (document.indexContentDigest ?? document.sourceDigest)
      deleting.set(deletion, matches)
      const targeted = (entry: Entry) => entry.document.path === document.path
        && (entry.indexKey === undefined ? matches(entry.document) : entry.indexKey === indexKey)
      for (const [key, entry] of entries) {
        if (!targeted(entry)) continue
        cancelEntry(entry, 'user')
        entries.delete(key)
      }
      const active = running
      if (active && targeted(active.entry)) {
        active.controller.abort()
        await active.promise
      }
      notify()
      return () => { deleting.delete(deletion); refresh() }
    },
    async suspend(): Promise<void> {
      if (disposed) return
      suspended = true
      for (const entry of entries.values()) cancelEntry(entry, 'suspended')
      entries.clear()
      const active = running
      active?.controller.abort()
      notify()
      await active?.promise
    },
    resume(): void {
      if (disposed) return
      suspended = false; refresh()
    },
    dispose(): Promise<void> {
      if (disposal) return disposal
      disposed = true
      for (const entry of entries.values()) cancelEntry(entry, 'disposed')
      entries.clear()
      const active = running
      let failure: { error: unknown } | undefined
      // Even a faulty subscription disposer cannot bypass the operation drain.
      // Register the promise first because abort listeners may dispose reentrantly.
      disposal = Promise.resolve().then(async () => {
        await active?.promise
        listeners.clear()
        if (failure) throw failure.error
      })
      try { unsubscribe() } catch (error) { failure = { error } }
      active?.controller.abort(); notify()
      return disposal
    },
  }
}
