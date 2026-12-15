import { z } from 'zod'

export const PDF_INDEXING_METHOD = 'pdf.indexing'
export const EMBEDDING_TEST_METHOD = 'pdf.embedding.test'
export const RETRIEVAL_REBUILD_METHOD = 'pdf.retrieval.rebuild'
export const PDF_INDEXING_DIAGNOSTICS_METHOD = 'pdf.indexing.diagnostics'

const sessionId = z.string().min(1).max(512)
const documentId = z.string().min(1).max(512)

export const embeddingTestResultSchema = z.object({
  status: z.enum(['available', 'disabled', 'not-configured', 'unavailable']),
}).strict()

/** Profile-owned derived indexes; this operation never receives a document or file path. */
export const retrievalRebuildRequestSchema = z.object({}).strict()
export const retrievalRebuildResultSchema = z.object({ status: z.literal('invalidated') }).strict()

export const indexingDiagnosticsRequestSchema = z.object({
  action: z.enum(['report', 'open']),
  sessionId, documentId,
  occurrence: z.number().int().positive(),
}).strict()
/** The report is a copyable JSON document; log contents are never sent to the model. */
export const indexingDiagnosticsResultSchema = z.object({
  directory: z.string().min(1).max(4096), report: z.string().min(1).max(256 * 1024), canOpen: z.boolean(),
}).strict()
export type PdfIndexingDiagnostics = z.infer<typeof indexingDiagnosticsResultSchema>

/** Documents choose content sources; engine selection belongs to global settings. */
export const documentIndexPolicySchema = z.object({
  indexScanPages: z.boolean(), indexImageDescriptions: z.boolean(),
}).strict()
export type PdfDocumentIndexPolicy = z.infer<typeof documentIndexPolicySchema>
const indexId = z.string().regex(/^[a-f0-9]{64}$/)
const cachedIndexSchema = z.object({
  id: indexId, model: z.string().min(1).max(512),
  fromPage: z.number().int().positive(), toPage: z.number().int().positive(),
  policy: documentIndexPolicySchema,
  state: z.enum(['reusable', 'incomplete', 'incompatible', 'damaged', 'unavailable']),
  reason: z.enum(['ready', 'incomplete', 'document-changed', 'model-changed', 'content-settings-changed', 'damaged', 'engine-unavailable']),
  indexedPages: z.number().int().nonnegative().optional(), embeddedChunks: z.number().int().nonnegative().optional(),
}).strict().refine(row => row.fromPage <= row.toPage, 'Invalid index page range')
/** Inventory describes verified persistent data for one authorized document. */
export const indexInventorySchema = z.object({
  indexes: z.array(cachedIndexSchema), currentKey: indexId.optional(),
  unavailableReason: z.literal('engine-unavailable').optional(),
}).strict()
export type PdfCachedIndex = z.infer<typeof cachedIndexSchema>
export type PdfIndexInventory = z.infer<typeof indexInventorySchema>
export const documentIndexSettingsSchema = z.object({
  documentId, revision: z.number().int().nonnegative(), policy: documentIndexPolicySchema,
  enabled: z.boolean(), cacheRevision: z.string().max(128).optional(),
}).strict()
export type PdfDocumentIndexSettings = z.infer<typeof documentIndexSettingsSchema>
export const indexingProgressSchema = z.object({
  indexedPages: z.number().int().nonnegative(), totalPages: z.number().int().positive(),
  failedPages: z.number().int().positive().optional(),
  embeddedChunks: z.number().int().nonnegative(), totalChunks: z.number().int().nonnegative(),
  phase: z.enum(['restoring', 'extracting', 'embedding', 'ready']).optional(),
  reusedChunks: z.number().int().nonnegative().optional(), computedChunks: z.number().int().nonnegative().optional(),
}).strict().refine(value => value.indexedPages <= value.totalPages && (value.failedPages ?? 0) <= value.totalPages
  && value.embeddedChunks <= value.totalChunks,
  'Invalid indexing progress').refine(value => value.reusedChunks === undefined && value.computedChunks === undefined
    || value.reusedChunks !== undefined && value.computedChunks !== undefined
      && value.reusedChunks + value.computedChunks === value.embeddedChunks, 'Invalid vector work counts')
export const indexingTaskSchema = z.object({
  documentId, title: z.string().min(1).max(512), occurrence: z.number().int().positive(),
  state: z.enum(['queued', 'running', 'ready', 'failed', 'cancelled']),
  progress: indexingProgressSchema.optional(), failureCode: z.string().max(128).optional(),
}).strict()
export const indexingSnapshotSchema = z.object({
  revision: z.string().min(1).max(128), enabled: z.boolean(), tasks: z.array(indexingTaskSchema).max(64),
  documents: z.array(documentIndexSettingsSchema).max(1024).optional(),
  inventory: indexInventorySchema.optional(),
}).strict()
export const indexingRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status'), sessionId, revision: z.string().min(1).max(128).optional() }).strict(),
  z.object({ action: z.literal('inspect'), sessionId, documentId }).strict(),
  z.object({ action: z.literal('delete'), sessionId, documentId, indexId }).strict(),
  z.object({ action: z.literal('start'), sessionId, documentId }).strict(),
  z.object({ action: z.literal('resume'), sessionId, documentId }).strict(),
  z.object({ action: z.literal('rebuild'), sessionId, documentId }).strict(),
  z.object({ action: z.literal('cancel'), sessionId, documentId }).strict(),
  z.object({ action: z.literal('configure'), sessionId, documentId,
    revision: z.number().int().nonnegative(), policy: documentIndexPolicySchema }).strict(),
  z.object({ action: z.literal('defaults'), sessionId, documentId, revision: z.number().int().nonnegative() }).strict(),
])
export type PdfIndexingTask = z.infer<typeof indexingTaskSchema>
export type PdfIndexingSnapshot = z.infer<typeof indexingSnapshotSchema>
