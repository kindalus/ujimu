import { createError, defineEventHandler } from 'h3'

// Contract skeleton: always the uniform 404 until the endpoint is implemented.
export default defineEventHandler(() => {
  throw createError({ statusCode: 404, statusMessage: 'Source excerpt not found' })
})
