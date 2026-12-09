import { createError, defineEventHandler, getQuery } from 'h3'
import { summarizeComponentMeasures, type ComponentMeasures } from '../../../utils/analytics/components'
import { listQuestionAnalytics } from '../../../utils/analytics/questions'
import { requireAdmin } from '../../../utils/admin/guards'
import { initializeDatabase } from '../../../utils/db'

export default defineEventHandler(async (event) => {
  const database = await initializeDatabase()
  requireAdmin(database, event)
  const query = getQuery(event)
  const specialistId = typeof query.specialistId === 'string' ? query.specialistId.trim() : ''
  if (!specialistId) {
    throw createError({ statusCode: 400, statusMessage: 'specialistId is required', data: { code: 'INVALID_SPECIALIST_ID' } })
  }

  const analytics = listQuestionAnalytics(database, { specialistId })
  let componentMeasures: ComponentMeasures | null = null
  try {
    componentMeasures = summarizeComponentMeasures(database, { specialistId })
  } catch {
    console.error('[ujimu] component measures failed', { code: 'COMPONENT_MEASURES_FAILED' })
  }

  return {
    ...analytics,
    componentMeasures
  }
})
