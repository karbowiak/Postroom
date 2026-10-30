import type { z } from 'zod'
import { createError } from 'h3'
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
