import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { storedIndexHeadKey, storedIndexPageKey, type StoredIndexHead } from '../indexing/stored-index.js'
import { storedIndexCatalogMetadataSchema, type IndexWriteOwner, type StoredIndexCatalogEntry,
  type StoredIndexCatalogMetadata } from '../indexing/types.js'

export function initializeIndexCatalog(db: DatabaseSync): void {
  db.exec(`
    BEGIN IMMEDIATE;
    CREATE INDEX IF NOT EXISTS records_key ON records(key);
    CREATE TABLE IF NOT EXISTS index_catalog (
      document_path TEXT NOT NULL, index_key TEXT NOT NULL, metadata TEXT, lease TEXT NOT NULL,
      PRIMARY KEY(document_path,index_key)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS catalog_owners ON index_catalog(index_key) WHERE metadata IS NOT NULL;
    CREATE TABLE IF NOT EXISTS index_records (
      index_key TEXT NOT NULL, record_key TEXT NOT NULL, PRIMARY KEY(index_key,record_key)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS record_owners ON index_records(record_key);
    PRAGMA user_version=2;
    COMMIT;
  `)
}

export function listIndexCatalog(db: DatabaseSync, path: string, after: string, limit: number): StoredIndexCatalogEntry[] {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('Invalid PDF index catalog page size')
  return db.prepare(`SELECT c.index_key,c.metadata,c.lease,
      CASE WHEN json_valid(r.envelope) THEN json_type(r.envelope,'$.payload.active') = 'object' END AS ready
    FROM index_catalog c LEFT JOIN records r ON r.key = 'index_head_' || c.index_key
    WHERE c.document_path = ? AND c.index_key > ? AND c.metadata IS NOT NULL ORDER BY c.index_key LIMIT ?`)
    .all(path, after, limit).map(row => {
      const meta = storedIndexCatalogMetadataSchema.parse(JSON.parse(String(row.metadata)))
      if (meta.documentPath !== path) throw new Error('Invalid PDF index catalog ownership')
      return { ...meta, key: String(row.index_key), ready: row.ready === 1, ownerLease: String(row.lease) }
    })
}

export function registerCatalogOwner(db: DatabaseSync, key: string, catalog: StoredIndexCatalogMetadata, claimOnly: boolean): string | false {
  const metadata = JSON.stringify(storedIndexCatalogMetadataSchema.parse(catalog))
  const existing = db.prepare('SELECT metadata,lease FROM index_catalog WHERE document_path=? AND index_key=?').get(catalog.documentPath, key)
  if (claimOnly && existing) return existing.metadata === null ? false : String(existing.lease)
  const lease = existing?.metadata ? String(existing.lease) : randomUUID()
  if (existing?.metadata !== metadata) db.prepare('INSERT OR REPLACE INTO index_catalog(document_path,index_key,metadata,lease) VALUES (?,?,?,?)')
    .run(catalog.documentPath, key, metadata, lease)
  return lease
}

export function hasCatalogOwner(db: DatabaseSync, path: string, key: string, lease?: string): boolean {
  const row = db.prepare('SELECT lease FROM index_catalog WHERE document_path=? AND index_key=? AND metadata IS NOT NULL').get(path, key)
  return !!row && (lease === undefined || row.lease === lease)
}

export function checkIndexWriter(db: DatabaseSync, owner: IndexWriteOwner, head: StoredIndexHead | undefined): void {
  if (!owner.ownerLease || !hasCatalogOwner(db, owner.documentPath, owner.key, owner.ownerLease) ||
    ![head?.active, head?.pending, ...(head?.seeds ?? [])].some(g => g?.id === owner.generation)) {
    throw Object.assign(new Error('PDF index was deleted or its generation was replaced.'), { code: 'pdf/index-storage-stale' })
  }
}

export function ownIndexRecord(db: DatabaseSync, indexKey: string, recordKey: string): void {
  db.prepare('INSERT OR IGNORE INTO index_records(index_key,record_key) VALUES (?,?)').run(indexKey, recordKey)
}

/** Save legacy references before collecting their page header: after a rebuild
 * that header may be the only provenance for otherwise orphaned vectors. */
export function ownPageReferences(db: DatabaseSync, key: string, pageKey: string): void {
  db.prepare(`INSERT OR IGNORE INTO index_records(index_key,record_key)
    SELECT ?,json_extract(envelope,'$.payload.contentKey') FROM records WHERE key=? AND json_valid(envelope)
    UNION ALL SELECT ?,json_extract(ref.value,'$.key') FROM records r, json_each(r.envelope,'$.payload.vectorRefs') ref
      WHERE r.key=? AND json_valid(r.envelope)`).run(key, pageKey, key, pageKey)
}

/** Page headers contain only identifiers and summaries. Inspect legacy headers
 * inside SQLite so deleting a page never requires loading PDF text or vectors. */
export function removeCatalogIndex(db: DatabaseSync, path: string, key: string, head: StoredIndexHead | undefined): void {
  db.prepare('UPDATE index_catalog SET metadata=NULL WHERE document_path=? AND index_key=?').run(path, key)
  if (db.prepare('SELECT 1 FROM index_catalog WHERE index_key=? AND metadata IS NOT NULL LIMIT 1').get(key)) return

  db.exec(`CREATE TEMP TABLE IF NOT EXISTS gc_pages(key TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TEMP TABLE IF NOT EXISTS gc_records(key TEXT PRIMARY KEY) WITHOUT ROWID;
    DELETE FROM gc_pages; DELETE FROM gc_records`)
  db.prepare("INSERT INTO gc_pages SELECT record_key FROM index_records WHERE index_key=? AND record_key GLOB 'index_page_*'").run(key)
  const generations = [head?.active, head?.pending, ...(head?.seeds ?? []), ...(head?.retired ?? [])].flatMap(g => g ? [g.id] : [])
  const oldPages = db.prepare(`SELECT key,json_extract(envelope,'$.payload.page') AS page,
      json_extract(envelope,'$.payload.generation') AS generation FROM records
    WHERE key GLOB 'index_page_*' AND json_valid(envelope)
      AND json_extract(envelope,'$.payload.generation') IN (SELECT value FROM json_each(?))`)
  const addPage = db.prepare('INSERT OR IGNORE INTO gc_pages VALUES (?)')
  for (const row of oldPages.iterate(JSON.stringify(generations))) {
    if (storedIndexPageKey(key, String(row.generation), Number(row.page)) === row.key) addPage.run(row.key)
  }

  db.prepare(`INSERT INTO gc_records SELECT record_key FROM index_records
    WHERE index_key=? AND record_key NOT GLOB 'index_page_*'`).run(key)
  db.exec(`INSERT OR IGNORE INTO gc_records
      SELECT json_extract(envelope,'$.payload.contentKey') FROM records
      WHERE key IN (SELECT key FROM gc_pages) AND json_valid(envelope);
    INSERT OR IGNORE INTO gc_records
      SELECT json_extract(ref.value,'$.key') FROM records r, json_each(r.envelope,'$.payload.vectorRefs') ref
      WHERE r.key IN (SELECT key FROM gc_pages) AND json_valid(r.envelope);
    DELETE FROM records WHERE key IN (SELECT key FROM gc_pages);`)
  db.prepare('DELETE FROM records WHERE key=?').run(storedIndexHeadKey(key))
  db.prepare('DELETE FROM index_records WHERE index_key=?').run(key)
  // Preserve references of registered and unregistered indexes, including a
  // builder that has claimed its vector but hasn't published its checkpoint.
  db.exec(`DELETE FROM gc_records WHERE EXISTS(SELECT 1 FROM index_records WHERE record_key=gc_records.key);
    DELETE FROM gc_records WHERE key IN (
      SELECT json_extract(envelope,'$.payload.contentKey') FROM records WHERE key GLOB 'index_page_*' AND json_valid(envelope)
      UNION ALL SELECT json_extract(ref.value,'$.key') FROM records r, json_each(r.envelope,'$.payload.vectorRefs') ref
        WHERE r.key GLOB 'index_page_*' AND json_valid(r.envelope));
    DELETE FROM records WHERE key IN (SELECT key FROM gc_records) AND (key GLOB 'index_content_*' OR key GLOB 'index_vector_*'
      OR (key GLOB 'retrieval_*' AND json_valid(envelope) AND json_extract(envelope,'$.payload.encoding')='float32-le-base64'));
    DELETE FROM gc_pages; DELETE FROM gc_records;`)
}
