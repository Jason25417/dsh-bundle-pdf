import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { parseIndexHead, storedIndexHeadKey, storedIndexPageKey } from '../indexing/stored-index.js'
import type { IndexWriteOwner, IndexHeadPublication } from '../indexing/types.js'
import { checkIndexWriter, hasCatalogOwner, initializeIndexCatalog, listIndexCatalog, ownIndexRecord, ownPageReferences,
  registerCatalogOwner, removeCatalogIndex } from './index-catalog.js'

export interface RetrievalStoreMetric {
  stage: 'store-read' | 'store-write' | 'store-serialize' | 'store-verify'
  durationMs: number
  bytes?: number
  records?: number
  cacheHit?: boolean
}
interface RetrievalStoreOptions {
  directory: string
  maxMemoryBytes?: number
  maxRecordBytes?: number
  onMetric?(metric: RetrievalStoreMetric): void
}
interface CachedRecord { text: string; bytes: number }
interface EncodedRecord { id: string; key: string; text: string; bytes: number }
const databaseName = 'records.sqlite'
const json = z.json()
const hasCode = (error: unknown, code: string) => !!error && typeof error === 'object' && 'code' in error && error.code === code
const failure = (code: string, message: string, cause?: unknown) => Object.assign(new Error(message, { cause }), { code: `pdf/index-storage-${code}` })
function storageError(error: unknown, operation: string): Error {
  if (error instanceof Error && error.message.includes('volatile PDF index budget exceeded')) {
    return failure('limit', 'Supply a persistent store for this PDF index.')
  }
  if (error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code.startsWith('pdf/index-storage-')) return error
  if (error && typeof error === 'object' && 'errcode' in error && [11, 26].includes(Number(error.errcode) & 255)) {
    return failure('corrupt', 'The PDF index database is damaged. Rebuild its index storage.', error)
  }
  return failure(`${operation}-failed`, 'The PDF index storage operation failed. Check storage permissions and available disk space.', error)
}

/** SQLite owns complete records and atomic batches; the hot cache owns only
 * bounded, validated immutable strings. No corpus-wide key map enters memory. */
export function createRetrievalStore(options: RetrievalStoreOptions) {
  return openRetrievalStore(options)
}

/** Standalone callers without a profile get the same catalog and transactions
 * in memory. The byte budget covers records, including their ownership data. */
export function createVolatileIndexStore(maxBytes: number) {
  return openRetrievalStore({ directory: ':memory:', maxMemoryBytes: 0 }, maxBytes)
}

function openRetrievalStore(options: RetrievalStoreOptions, volatileLimit?: number) {
  const directory = volatileLimit === undefined ? resolve(options.directory) : ':memory:'
  const databasePath = volatileLimit === undefined ? join(directory, databaseName) : ':memory:'
  const envelopeOverhead = Buffer.byteLength('{"version":1,"key":"","payload":,"checksum":"' + '0'.repeat(64) + '"}')
  const maxMemoryBytes = options.maxMemoryBytes ?? 8 * 1024 * 1024
  const maxRecordBytes = options.maxRecordBytes ?? 16 * 1024 * 1024
  if (!Number.isSafeInteger(maxMemoryBytes) || maxMemoryBytes < 0 || !Number.isSafeInteger(maxRecordBytes) || maxRecordBytes < 1) {
    throw new RangeError('Invalid PDF index storage limits')
  }
  const sqliteCacheBytes = Math.min(8 * 1024 * 1024, Math.max(64 * 1024, maxMemoryBytes))
  const maxPendingBytes = Math.max(maxMemoryBytes, maxRecordBytes * 2)
  const hot = new Map<string, CachedRecord>()
  let memoryBytes = 0, pendingCalls = 0, pendingBytes = 0, diskReads = 0, diskWrites = 0, cacheHits = 0, commits = 0
  let sealed = false, tail = Promise.resolve(), disposal: Promise<void> | undefined
  let lastYieldAt = performance.now()
  let database: DatabaseSync | undefined, initialization: Promise<DatabaseSync> | undefined, dataVersion = 0

  function metric(event: RetrievalStoreMetric): void {
    try { void Promise.resolve(options.onMetric?.(event)).catch(() => {}) } catch { /* Passive diagnostics cannot own storage. */ }
  }
  function digest(key: string): string {
    if (typeof key !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,511}$/.test(key)) {
      throw failure('key', 'The PDF index record key is invalid.')
    }
    return createHash('sha256').update(key).digest('hex')
  }
  async function checkedDirectory(path: string, create = false): Promise<boolean> {
    let stat
    try { stat = await lstat(path) } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error
      if (!create) return false
      await mkdir(path, { recursive: true, mode: 0o700 }); stat = await lstat(path)
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw failure('unsafe', 'The PDF index storage contains an unsafe directory.')
    if (create) await chmod(path, 0o700)
    return true
  }
  async function checkedDatabaseFiles(): Promise<void> {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const path = databasePath + suffix
      let stat
      try { stat = await lstat(path) } catch (error) { if (hasCode(error, 'ENOENT')) continue; throw error }
      if (!stat.isFile() || stat.isSymbolicLink()) throw failure('unsafe', 'The PDF index storage contains an unsafe database file.')
      await chmod(path, 0o600)
    }
  }
  function forget(id: string): void {
    const previous = hot.get(id)
    if (previous) { hot.delete(id); memoryBytes -= previous.bytes }
  }
  function emptyHot(): void { hot.clear(); memoryBytes = 0 }
  function remember(id: string, text: string): void {
    forget(id)
    const bytes = text.length * 2 + 256
    if (bytes > maxMemoryBytes) return
    while (hot.size && (memoryBytes + bytes > maxMemoryBytes || hot.size >= 1024)) {
      const oldest = hot.entries().next().value!
      hot.delete(oldest[0]); memoryBytes -= oldest[1].bytes
    }
    hot.set(id, { text, bytes }); memoryBytes += bytes
  }
  function encode(key: string, value: unknown): EncodedRecord {
    const started = performance.now(), id = digest(key)
    let text: string
    try {
      const payload = JSON.stringify(json.parse(value))
      const checksum = createHash('sha256').update(payload).digest('hex')
      // Serialize page content once before adding the small identity wrapper.
      text = `{"version":1,"key":${JSON.stringify(key)},"payload":${payload},"checksum":"${checksum}"}`
    } catch { throw failure('invalid-record', 'The PDF index record is not valid JSON data.') }
    const bytes = Buffer.byteLength(text)
    if (bytes > maxRecordBytes) throw failure('record-too-large', 'The PDF index record exceeds its storage limit.')
    metric({ stage: 'store-serialize', durationMs: performance.now() - started, bytes, records: 1 })
    return { id, key, text, bytes }
  }
  function decode(text: string, key: string): unknown {
    const started = performance.now()
    try {
      let value: unknown
      try { value = JSON.parse(text) } catch { throw failure('corrupt', 'The PDF index record is not valid JSON.') }
      if (!value || typeof value !== 'object' || !('version' in value) || value.version !== 1 || !('key' in value)
        || value.key !== key || !('payload' in value) || !('checksum' in value)
        || value.checksum !== createHash('sha256').update(JSON.stringify(value.payload)).digest('hex')
        || !json.safeParse(value.payload).success) throw failure('corrupt', 'The PDF index record identity is invalid.')
      return value.payload
    } finally { metric({ stage: 'store-verify', durationMs: performance.now() - started, bytes: Buffer.byteLength(text), records: 1 }) }
  }
  function transaction(db: DatabaseSync, operation: () => void | number, records = 0, bytes = 0): void {
    const started = performance.now()
    db.exec('BEGIN IMMEDIATE')
    try {
      const written = operation()
      if (typeof written === 'number') records = written
      db.exec('COMMIT'); commits++; diskWrites += records
    }
    catch (error) { try { db.exec('ROLLBACK') } catch { /* Preserve the original storage error. */ } throw error }
    finally { metric({ stage: 'store-write', durationMs: performance.now() - started, bytes, records }) }
  }
  function readRow(db: DatabaseSync, key: string, id = digest(key)) {
    // Read the bounded metadata first inside SQLite. A damaged length column
    // cannot make the JS runtime allocate an arbitrarily large string.
    const row = db.prepare('SELECT key,bytes,length(CAST(envelope AS BLOB)) AS actualBytes,CASE WHEN length(CAST(envelope AS BLOB)) <= ? THEN envelope END AS envelope FROM records WHERE id = ?')
      .get(maxRecordBytes, id)
    if (!row) return undefined
    if (Number(row.actualBytes) > maxRecordBytes) throw failure('record-too-large', 'The PDF index record exceeds its storage limit.')
    if (row.key !== key || typeof row.envelope !== 'string' || Number(row.bytes) !== Buffer.byteLength(row.envelope)) {
      throw failure('corrupt', 'The PDF index record identity is invalid.')
    }
    return { text: row.envelope, bytes: Number(row.bytes) }
  }
  function readValue(db: DatabaseSync, key: string): unknown {
    const row = readRow(db, key)
    return row && decode(row.text, key)
  }
  function currentHead(db: DatabaseSync, key: string) {
    return parseIndexHead(readValue(db, storedIndexHeadKey(key)), key)
  }
  function invalidateExternalWrites(db: DatabaseSync): void {
    const current = Number(db.prepare('PRAGMA data_version').get()!.data_version)
    if (dataVersion && current !== dataVersion) emptyHot()
    dataVersion = current
  }
  function insertRecords(db: DatabaseSync) {
    const insert = db.prepare('INSERT OR REPLACE INTO records(id,key,envelope,bytes) VALUES (?,?,?,?)')
    const usage = volatileLimit === undefined ? undefined : db.prepare(
      'SELECT used, coalesce((SELECT bytes-length(key)-? FROM records WHERE id=?),0) AS previous FROM volatile_budget')
    return (record: EncodedRecord) => {
      if (usage && volatileLimit !== undefined) {
        const budget = usage.get(envelopeOverhead, record.id)!
        const used = Number(budget.used), requested = record.bytes - record.key.length - envelopeOverhead
        if (used - Number(budget.previous) + requested > volatileLimit) {
          throw Object.assign(failure('limit', 'Supply a persistent store for this PDF index.'),
            { budget: { kind: 'record', limit: volatileLimit, used, requested } })
        }
      }
      insert.run(record.id, record.key, record.text, record.bytes)
    }
  }
  function writeRows(db: DatabaseSync, records: readonly EncodedRecord[], cache: boolean, owner?: IndexWriteOwner): void {
    invalidateExternalWrites(db)
    const insert = insertRecords(db)
    transaction(db, () => {
      if (owner) checkIndexWriter(db, owner, currentHead(db, owner.key))
      for (const row of records) {
        insert(row)
        if (owner) {
          ownIndexRecord(db, owner.key, row.key)
          if (row.key.startsWith('index_page_')) ownPageReferences(db, owner.key, row.key)
        }
      }
    }, records.length,
      records.reduce((sum, row) => sum + row.bytes, 0))
    for (const row of records) { if (cache) remember(row.id, row.text); else forget(row.id) }
  }
  async function ensureDatabase(): Promise<DatabaseSync> {
    if (initialization) return initialization
    const pending = (async () => {
      if (volatileLimit === undefined) {
        await checkedDirectory(directory, true)
        await checkedDatabaseFiles()
        try {
          const handle = await open(databasePath, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600)
          await handle.close()
        } catch (error) { if (!hasCode(error, 'EEXIST')) throw error }
      }
      const db = new DatabaseSync(databasePath)
      try {
        db.exec(`PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA cache_size=-${Math.ceil(sqliteCacheBytes / 1024)}; PRAGMA mmap_size=0; PRAGMA temp_store=FILE; PRAGMA trusted_schema=OFF;`)
        const version = Number(db.prepare('PRAGMA user_version').get()!.user_version)
        if (version !== 0 && version !== 1 && version !== 2) throw failure('corrupt', 'The PDF index database version is unsupported.')
        db.exec('CREATE TABLE IF NOT EXISTS records(id TEXT PRIMARY KEY, key TEXT NOT NULL, envelope TEXT NOT NULL, bytes INTEGER NOT NULL)')
        const columns = db.prepare('PRAGMA table_info(records)').all()
        if (columns.map(row => row.name).join(',') !== 'id,key,envelope,bytes' || Number(columns[0]?.pk) !== 1) {
          throw failure('corrupt', 'The PDF index database schema is invalid.')
        }
        if (version < 2) initializeIndexCatalog(db)
        if (volatileLimit === undefined) await checkedDatabaseFiles()
        else initializeVolatileBudget(db, volatileLimit, envelopeOverhead)
        database = db
        dataVersion = Number(db.prepare('PRAGMA data_version').get()!.data_version)
        return db
      } catch (error) { database = undefined; db.close(); throw error }
    })()
    initialization = pending
    void pending.catch(() => { if (initialization === pending) initialization = undefined })
    return pending
  }
  function enqueue<T>(operation: string, bytes: number, run: () => Promise<T>): Promise<T> {
    if (sealed) return Promise.reject(failure('closed', 'The PDF index storage is closed.'))
    if (pendingCalls >= 256 || pendingBytes + bytes > maxPendingBytes) {
      return Promise.reject(failure('busy', 'The PDF index storage queue is full. Retry after pending work finishes.'))
    }
    pendingCalls++; pendingBytes += bytes
    const task = tail.then(async () => {
      // DatabaseSync transactions are deliberately atomic. Between operations,
      // let Host input/cancellation run instead of chaining unbounded microtasks.
      if (performance.now() - lastYieldAt >= 8) {
        await new Promise<void>(resolve => setImmediate(resolve)); lastYieldAt = performance.now()
      }
      return run()
    }).catch(error => { throw storageError(error, operation) })
    tail = task.then(() => {}, () => {}).finally(() => { pendingCalls--; pendingBytes -= bytes })
    return task
  }
  async function setMany(entries: readonly (readonly [string, unknown])[], owner?: IndexWriteOwner): Promise<void> {
    if (sealed) throw failure('closed', 'The PDF index storage is closed.')
    if (!Array.isArray(entries) || entries.length > 256) throw failure('busy', 'The PDF index batch exceeds its record limit.')
    const records: EncodedRecord[] = []
    let bytes = 0
    for (const [key, value] of entries) {
      const record = encode(key, value)
      bytes += record.text.length * 2
      if (bytes > maxPendingBytes) throw failure('busy', 'The PDF index storage queue is full. Retry after pending work finishes.')
      records.push(record)
    }
    if (!records.length) return
    return enqueue('write', bytes, async () => { writeRows(await ensureDatabase(), records, true, owner) })
  }
  return {
    directory,
    async has(key: string): Promise<boolean> {
      const id = digest(key)
      return enqueue('read', 0, async () => {
        const started = performance.now(), db = await ensureDatabase()
        invalidateExternalWrites(db)
        // Summary restoration needs a presence fence, not a decoded page.
        // Full integrity validation remains mandatory when get reads content.
        const row = db.prepare('SELECT key,bytes FROM records WHERE id = ?').get(id)
        diskReads++
        if (row) {
          if (row.key !== key || !Number.isSafeInteger(row.bytes) || Number(row.bytes) < 1) {
            throw failure('corrupt', 'The PDF index record identity is invalid.')
          }
          if (Number(row.bytes) > maxRecordBytes) throw failure('record-too-large', 'The PDF index record exceeds its storage limit.')
        }
        metric({ stage: 'store-read', durationMs: performance.now() - started, bytes: 0, records: row ? 1 : 0, cacheHit: false })
        return row !== undefined
      })
    },
    async get(key: string): Promise<unknown> {
      const id = digest(key)
      return enqueue('read', 0, async () => {
        const started = performance.now(), db = await ensureDatabase()
        invalidateExternalWrites(db)
        const cached = hot.get(id)
        if (cached) {
          hot.delete(id); hot.set(id, cached); cacheHits++
          const value = JSON.parse(cached.text).payload
          metric({ stage: 'store-read', durationMs: performance.now() - started, bytes: Buffer.byteLength(cached.text), records: 1, cacheHit: true })
          return value
        }
        const row = readRow(db, key, id)
        diskReads++
        if (!row) { metric({ stage: 'store-read', durationMs: performance.now() - started, records: 0, cacheHit: false }); return undefined }
        const value = decode(row.text, key)
        remember(id, row.text)
        metric({ stage: 'store-read', durationMs: performance.now() - started, bytes: Number(row.bytes), records: 1, cacheHit: false })
        return value
      })
    },
    async set(key: string, value: unknown): Promise<void> {
      const record = encode(key, value)
      return enqueue('write', record.text.length * 2, async () => { writeRows(await ensureDatabase(), [record], true) })
    },
    async compareAndSet(key: string, expected: unknown, value: unknown): Promise<boolean> {
      const record = encode(key, value), previous = expected === undefined ? undefined : encode(key, expected)
      return enqueue('write', (record.text.length + (previous?.text.length ?? 0)) * 2, async () => {
        const db = await ensureDatabase(); invalidateExternalWrites(db)
        let changed = false
        transaction(db, () => {
          const row = readRow(db, key, record.id)
          if (row) {
            decode(row.text, key)
            if (!previous || row.text !== previous.text) return 0
          } else if (previous) return 0
          insertRecords(db)(record)
          changed = true
          return 1
        }, 0, record.bytes)
        if (changed) remember(record.id, record.text)
        else forget(record.id)
        return changed
      })
    },
    setMany,
    setIndexRecords(owner: IndexWriteOwner, entries: readonly (readonly [string, unknown])[]) { return setMany(entries, owner) },
    getIndexVector(owner: IndexWriteOwner, key: string): Promise<unknown> {
      return enqueue('read', 0, async () => {
        const db = await ensureDatabase()
        let value: unknown
        transaction(db, () => {
          checkIndexWriter(db, owner, currentHead(db, owner.key))
          value = readValue(db, key)
          if (value !== undefined) ownIndexRecord(db, owner.key, key)
        })
        return value
      })
    },
    listIndexes(documentPath: string, after = '', limit = 100) {
      return enqueue('read', 0, async () => listIndexCatalog(await ensureDatabase(), documentPath, after, limit))
    },
    commitIndexHead(key: string, expected: unknown, next: unknown, options: IndexHeadPublication = {}): Promise<boolean | string> {
      const nextHead = parseIndexHead(next, key), previous = parseIndexHead(expected, key)
      if (!nextHead) throw failure('corrupt', 'The PDF index head is missing.')
      const record = encode(storedIndexHeadKey(key), nextHead)
      return enqueue('write', record.text.length * 2, async () => {
        const db = await ensureDatabase(); invalidateExternalWrites(db)
        let accepted: boolean | string = false
        transaction(db, () => {
          let current, repairing = false
          try { current = currentHead(db, key) } catch (error) {
            if (!options.repair || !hasCode(error, 'pdf/index-storage-corrupt')) throw error
            repairing = true
          }
          if ((options.repair && !repairing) || JSON.stringify(current) !== JSON.stringify(previous)) return 0
          if (options.documentPath && (!options.ownerLease || !hasCatalogOwner(db, options.documentPath, key, options.ownerLease))) return 0
          accepted = options.catalog ? registerCatalogOwner(db, key, options.catalog, !!options.claimOnly) : true
          if (!accepted) return 0
          if (next === expected) return 0
          insertRecords(db)(record)
          return 1
        })
        forget(record.id)
        return accepted
      })
    },
    deleteIndexPage(key: string, generation: string, page: number): Promise<void> {
      const pageKey = storedIndexPageKey(key, generation, page), id = digest(pageKey)
      return enqueue('delete', 0, async () => {
        const db = await ensureDatabase()
        transaction(db, () => {
          const head = currentHead(db, key)
          if (!head?.retired?.some(value => value.id === generation)) return
          ownPageReferences(db, key, pageKey)
          db.prepare('DELETE FROM records WHERE id=?').run(id)
        })
        forget(id)
      })
    },
    deleteIndex(documentPath: string, key: string, ownerLease?: string): Promise<void> {
      return enqueue('delete', 0, async () => {
        const db = await ensureDatabase()
        transaction(db, () => {
          if (!hasCatalogOwner(db, documentPath, key, ownerLease)) return
          let head
          try { head = currentHead(db, key) } catch (error) {
            if (!hasCode(error, 'pdf/index-storage-corrupt')) throw error
          }
          removeCatalogIndex(db, documentPath, key, head)
        })
        emptyHot()
      })
    },
    async delete(key: string): Promise<void> {
      const id = digest(key)
      return enqueue('delete', 0, async () => {
        const db = await ensureDatabase(); invalidateExternalWrites(db)
        transaction(db, () => { db.prepare('DELETE FROM records WHERE id = ?').run(id) })
        forget(id)
      })
    },
    async clear(): Promise<void> {
      return enqueue('clear', 0, async () => {
        const db = await ensureDatabase()
        transaction(db, () => { db.exec('DELETE FROM records; DELETE FROM index_catalog; DELETE FROM index_records') })
        emptyHot()
      })
    },
    diagnostics() { return { backend: 'sqlite' as const, sqliteCacheBytes, memoryBytes, entries: hot.size, pendingCalls, pendingBytes, diskReads, diskWrites, cacheHits, commits } },
    dispose(): Promise<void> {
      if (disposal) return disposal
      sealed = true
      disposal = tail.then(() => {
        emptyHot()
        database?.close(); database = undefined; initialization = undefined
      })
      return disposal
    },
  }
}

function initializeVolatileBudget(db: DatabaseSync, limit: number, overhead: number): void {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid volatile index size limit')
  db.exec(`PRAGMA temp_store=MEMORY; PRAGMA recursive_triggers=ON;
    CREATE TEMP TABLE volatile_budget(used INTEGER NOT NULL); INSERT INTO volatile_budget VALUES (0);
    CREATE TEMP TRIGGER check_budget AFTER UPDATE ON volatile_budget WHEN new.used > ${limit}
    BEGIN SELECT RAISE(ABORT,'volatile PDF index budget exceeded'); END;`)
  const charges = {
    records: (row: string) => `${row}.bytes - length(${row}.key) - ${overhead}`,
    index_catalog: (row: string) => `length(${row}.document_path) + length(${row}.index_key) + length(${row}.lease) + coalesce(length(${row}.metadata),0)`,
    index_records: (row: string) => `length(${row}.index_key) + length(${row}.record_key)`,
  }
  for (const [table, size] of Object.entries(charges)) {
    db.exec(`CREATE TEMP TRIGGER charge_${table} AFTER INSERT ON ${table} BEGIN UPDATE volatile_budget SET used=used+(${size('new')}); END;
      CREATE TEMP TRIGGER refund_${table} AFTER DELETE ON ${table} BEGIN UPDATE volatile_budget SET used=used-(${size('old')}); END;
      CREATE TEMP TRIGGER update_${table} AFTER UPDATE ON ${table} BEGIN UPDATE volatile_budget SET used=used-(${size('old')})+(${size('new')}); END;`)
  }
}
