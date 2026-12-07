import { resolve } from 'node:path'
import { z } from 'zod'

const schema = z.object({
  PUBLIC_URL: z.url().default('http://localhost:3010'),
  DATA_DIR: z.string().default('.data'),
  DATABASE_URL: z.string().default(''),
  DATABASE_POOL_SIZE: z.coerce.number().int().min(1).max(100).default(10),
  POSTROOM_PRIVATE_SERVERS: z.string().default(''),
  SYNC_ON_START: z.string().default('true'),
  POSTROOM_BACKGROUND_TASKS: z.enum(['true', 'false']).default('true'),
  POSTROOM_MCP_REQUEST_LOGS: z.enum(['true', 'false']).default('true'),
  POSTROOM_APPLY_MIGRATIONS: z.enum(['true', 'false']).default('true'),
  POSTROOM_QUEUE_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  TRUST_PROXY: z.string().default('false'),
  WEB_PUSH_SUBJECT: z
    .string()
    .regex(/^(?:mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)?$/)
    .default(''),
})
export const config = schema.parse(process.env)
export const publicUrl = config.PUBLIC_URL.replace(/\/$/, '')
const origin = new URL(publicUrl)
if (
  origin.origin !== publicUrl ||
  origin.username ||
  origin.password ||
  !(
    origin.protocol === 'https:' ||
    (origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))
  )
) {
  throw new Error('PUBLIC_URL must be an HTTPS origin, or an HTTP loopback origin for local development.')
}
export const dataDirectory = resolve(config.DATA_DIR)

/** The Ollama servers this instance permits. */
export function ollamaOrigins() {
  const origins =
    process.env.POSTROOM_OLLAMA_ORIGINS || 'http://127.0.0.1:11434,http://localhost:11434,http://[::1]:11434'
  return origins.split(',').map(origin => new URL(origin.trim()).origin)
}
