import { createError, defineEventHandler, getRouterParam, setResponseStatus } from 'h3'
import { recordAdminAuditEvent } from '../../../../../utils/admin/audit'
import { requireAdmin } from '../../../../../utils/admin/guards'
import { resolveAppConfig } from '../../../../../utils/config'
import { initializeDatabase } from '../../../../../utils/db'
import { buildWikiIndexPayload, getWikiIndexer } from '../../../../../utils/ingestion/wiki-index'
import { assertSameOriginRequest } from '../../../../../utils/security/request-guards'
import { getSpecialistById } from '../../../../../utils/specialists/registry'

export default defineEventHandler(async (event) => {
  const database = await initializeDatabase()
  const admin = requireAdmin(database, event)
  assertSameOriginRequest(event)

  const specialistId = getRouterParam(event, 'id')
  const specialist = specialistId ? await getSpecialistById(specialistId) : undefined
  if (!specialist) {
    throw createError({ statusCode: 404, statusMessage: 'Specialist not found' })
  }

  const indexer = getWikiIndexer()
  if (!indexer.isEnabled()) {
    throw conflict('WIKI_INDEX_DISABLED', 'A indexação da wiki não está activa neste ambiente.')
  }
  if (specialist.status === 'initializing' || specialist.status === 'failed') {
    throw conflict('SPECIALIST_NOT_READY', 'Aguarde pela conclusão da inicialização.')
  }
  if (indexer.status(specialist.id) === 'running') {
    throw conflict('WIKI_INDEX_RUNNING', 'Já existe uma indexação em curso para esta especialidade.')
  }

  const result = await indexer.enqueue({
    specialistId: specialist.id,
    dataDir: resolveAppConfig().dataDir,
    trigger: 'manual',
    full: true
  })
  if (result.status === 'disabled') {
    throw conflict('WIKI_INDEX_DISABLED', 'A indexação da wiki não está activa neste ambiente.')
  }

  recordAdminAuditEvent(database, { admin, action: 'wiki_index_requested', specialistId: specialist.id })
  setResponseStatus(event, 202)
  return { status: result.status, wiki_index: await buildWikiIndexPayload(specialist, indexer) }
})

function conflict(code: string, message: string) {
  return createError({ statusCode: 409, statusMessage: message, data: { code } })
}
