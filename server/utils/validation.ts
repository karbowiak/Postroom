import { z } from 'zod'
import { createError, getRouterParam, type H3Event } from 'h3'
export function validateInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) {
    throw createError({
      statusCode: 400,
      message: 'Invalid request parameters',
      data: { issues: result.error.issues.map(issue => ({ path: issue.path, message: issue.message })) },
    })
  }
  return result.data
}

const positiveInteger = z.coerce.number().int().positive()
export function positiveIntegerParam(event: H3Event, name = 'id') {
  return validateInput(positiveInteger, getRouterParam(event, name))
}
