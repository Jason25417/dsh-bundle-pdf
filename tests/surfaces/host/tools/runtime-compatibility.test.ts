import assert from 'node:assert/strict'
import test from 'node:test'
import { blankPdf as blankFixturePdf } from '../../../fixtures/plain-pdf.ts'
import { Context } from '@deepseek-ai/cordis'
import ToolsService, { type ToolExecutionInput } from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import Storage, { type KvUnit } from '@deepseek-ai/dsh-storage'
import { DomainFacility, defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { registerPdfAgentTools } from '../../../../src/surfaces/host/tools/agent-tools.ts'
import { createPdfService } from '../../../../src/capabilities/pdfium/index.ts'
import { createReaderContexts } from '../../../../src/layers/facade/navigation/index.ts'
import { draftSchema } from '../../../../src/layers/document/working-copy/index.ts'
import { createWorkspaces } from '../../../fixtures/working-copy-service.ts'
import { memoryWorkspace } from '../../../native-fixture.ts'

const sessionId = 'sdk-compatibility-session'
const address = sessionFileAddress(sessionId, '/fixtures/native.pdf')
const signal = new AbortController().signal
const agent = { session: { id: sessionId, header: { cwd: '/fixtures' } } }

async function blankPdf() {
  return blankFixturePdf(1, [300, 400])
}

test('published DSH native tool pipeline dispatches PDF tools and removes their fiber-owned registrations', async () => {
  const ctx = new Context()
  const fixture = memoryWorkspace(await blankPdf())
  const reader = createReaderContexts(fixture.workspaces)
  const pages = createPdfService(fixture.workspaces, {
    executable: 'unused-in-metadata-test',
    subprocess: {
      async resolveExecutable() { throw new Error('Metadata tools must not start a native process') },
      spawn() { throw new Error('Metadata tools must not start a native process') },
    },
  })
  try {
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolsService)
    await ctx.plugin(NativeToolRegistry)
    const owner = ctx.plugin({
      name: 'pdf-runtime-compatibility', inject: ['tools'],
      apply(scoped: Context) {
        const dispose = registerPdfAgentTools(scoped, fixture.workspaces, pages, reader)
        scoped.effect(() => dispose)
      },
    })
    await owner
    const opened = await fixture.workspaces.execute(sessionId, { action: 'open', sessionId, address }, agent, signal)
    assert.ok('document' in opened)
    reader.update(sessionId, { action: 'set', sessionId, tabId: 'reader-tab', leaseId: 'lease', sequence: 1,
      documentId: opened.id, contentVersion: opened.contentVersion, page: 1 })
    const schemas = (await ctx.systemPrompt.assemble()).tools
    assert.ok(schemas.some(tool => tool.name === 'pdf_current'))
    assert.ok(schemas.some(tool => tool.name === 'pdf_form_inspect'))
    assert.ok(schemas.some(tool => tool.name === 'pdf_form_fill'))

    // The real executor treats Agent as an opaque scope; this fixture supplies
    // only the session identity consumed by these PDF metadata tools.
    const toolAgent = agent as unknown as NonNullable<ToolExecutionInput['agent']>
    const run = async (name: string, args: object) => {
      const id = ToolCallId(`call-${name}`)
      const batch = await ctx.tools.execute({ agent: toolAgent, signal,
        calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }] })
      assert.equal(batch.results.length, 1)
      const [call] = batch.results
      assert.ok(call)
      assert.equal(call.callId, id)
      return call.result
    }
    const result = await run('pdf_current', {})
    assert.ok(result && !result.isError, JSON.stringify(result))
    assert.deepEqual(result.value, { status: 'active', documents: [{ documentId: opened.id,
      tabId: 'reader-tab', path: '/fixtures/native.pdf', page: 1, pageCount: 1,
      revision: opened.revision, contentVersion: opened.contentVersion }] })
    const text = result.content.find(part => part.type === 'text')
    assert.ok(text?.type === 'text')
    assert.match(text.text, new RegExp(opened.id))

    const invalid = await run('pdf_current', { unexpected: true })
    assert.equal(invalid.isError, true, 'the executor preserves PDF argument validation failures')
    await owner.dispose()
    assert.ok(!ctx.tools.getAll().some(tool => tool.name.startsWith('pdf_')))
    assert.equal((await run('pdf_current', {})).isError, true)
  } finally {
    await ctx.fiber.dispose()
    reader.dispose()
    await pages.dispose()
    await fixture.workspaces.dispose()
  }
})

test('a rejected DSH storage write does not advance the PDF draft and a durable retry can succeed', async () => {
  const ctx = new Context()
  const fixture = memoryWorkspace(await blankPdf())
  const records = new Map<string, unknown>()
  const rejectedWrite = new Error('Synthetic backend rejected the draft write before publication')
  let failNextWrite = false, unitClosed = false, backendWrites = 0
  const unit: KvUnit = {
    async loadAll() { return { tables: { drafts: Object.fromEntries(records) }, global: null } },
    async putRecord(_table, key, value) {
      backendWrites++
      if (failNextWrite) { failNextWrite = false; throw rejectedWrite }
      records.set(key, structuredClone(value))
    },
    async deleteRecord(_table, key) { records.delete(key) },
    async deleteRecords(_table, keys) { for (const key of keys) records.delete(key) },
    async setGlobal() { throw new Error('PDF drafts have no global record') },
    async close() { unitClosed = true },
  }
  await ctx.plugin(Storage)
  const unregister = ctx.storage.backend.register('pdf_test', { kv: { async open() { return unit } }, async close() {} })
  const facility = new DomainFacility(ctx, { backend: 'pdf_test' })
  const domain = await facility.open(defineDomain({ name: 'pdf_test_drafts', version: 1,
    layout: 'per-record', tables: { drafts: domainTable(draftSchema) } }))
  const table = domain.table('drafts')
  const workspaces = createWorkspaces(fixture.files, table)
  const reopened = createWorkspaces(fixture.files, table)
  try {
    const opened = await workspaces.execute(sessionId, { action: 'open', sessionId, address }, agent, signal)
    assert.ok('document' in opened)
    const edit = (id: string, revision: number, noteId: string) => workspaces.execute(sessionId, {
      action: 'change', sessionId, id, revision,
      operations: [{ type: 'add', annotation: { id: noteId, subtype: 'Text', page: 1,
        rect: [40, 40, 60, 60], contents: noteId } }],
    }, agent, signal)
    const first = await edit(opened.id, opened.revision, 'accepted-note')
    assert.ok('document' in first)
    failNextWrite = true
    await assert.rejects(edit(first.id, first.revision, 'rejected-note'), error => error === rejectedWrite)
    const confirmed = workspaces.readSnapshot(sessionId, first.id)
    assert.equal(confirmed.revision, first.revision)
    assert.equal(confirmed.dirty, true)
    assert.deepEqual(confirmed.document.annotations.map(note => note.id), ['accepted-note'])
    assert.equal(fixture.writes(), 0, 'draft failure never publishes the source PDF')
    const activeRecord = [...table.entries()].find(([, record]) => record.groups.length > 0)?.[1]
    assert.equal(activeRecord?.revision, first.revision, 'DSH domain keeps the last durably committed record')
    const writesAtFailure = backendWrites
    const retried = await edit(first.id, first.revision, 'retried-note')
    assert.ok('document' in retried)
    assert.equal(retried.revision, first.revision + 1)
    assert.equal(backendWrites, writesAtFailure + 1)
    const restored = await reopened.execute(sessionId, { action: 'open', sessionId, address }, agent, signal)
    assert.ok('document' in restored)
    assert.deepEqual(restored.document.annotations.map(note => note.id), ['accepted-note', 'retried-note'])
  } finally {
    await workspaces.dispose()
    await reopened.dispose()
    await fixture.workspaces.dispose()
    await facility.closeAll()
    unregister()
    await ctx.fiber.dispose()
  }
  assert.equal(unitClosed, true)
})
