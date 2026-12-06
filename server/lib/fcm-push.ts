import { createPrivateKey, sign } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createError } from 'h3'
import { z } from 'zod'

const tokenUrl = 'https://oauth2.googleapis.com/token'
const credentialsSchema = z.object({
  type: z.literal('service_account'),
  project_id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  client_email: z.email(),
  private_key: z.string(),
})
const tokenSchema = z.object({ access_token: z.string(), expires_in: z.number().positive() })
const errorSchema = z.object({
  error: z.object({ details: z.array(z.object({ errorCode: z.string().optional() })) }),
})
type Credentials = z.infer<typeof credentialsSchema>
type Alert = {
  id: string
  accountId: string
  title: string
  body: string
  url: string
  expiresAt: number
  deviceId?: string
}
function pushFailure(statusCode: number) {
  return createError({ statusCode, message: 'Firebase Cloud Messaging delivery failed.' })
}
function encode(value: object) {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}
function assertion(credentials: Credentials) {
  const iat = Math.floor(Date.now() / 1000)
  const claims = encode({
    iss: credentials.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: tokenUrl,
    iat,
    exp: iat + 3600,
  })
  const data = `${encode({ alg: 'RS256', typ: 'JWT' })}.${claims}`
  return `${data}.${sign('RSA-SHA256', Buffer.from(data), credentials.private_key).toString('base64url')}`
}
export function createFcmSender(
  credentials: Credentials,
  request: (url: string, init?: RequestInit) => Promise<Response> = fetch,
) {
  let token: { value: string; expiresAt: number } | undefined
  let refreshing: Promise<string> | undefined
  async function exchangeToken() {
    try {
      const response = await request(tokenUrl, {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: assertion(credentials),
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      })
      if (!response.ok) throw pushFailure(502)
      const result = tokenSchema.parse(await response.json())
      token = { value: result.access_token, expiresAt: Date.now() + result.expires_in * 1000 }
      return token.value
    } catch {
      throw pushFailure(502)
    }
  }
  async function accessToken() {
    if (token && token.expiresAt > Date.now() + 60000) return token.value
    refreshing ??= exchangeToken().finally(() => {
      refreshing = undefined
    })
    return await refreshing
  }
  return async (registrationToken: string, alert: Alert) => {
    const bearer = await accessToken()
    const response = await request(
      `https://fcm.googleapis.com/v1/projects/${credentials.project_id}/messages:send`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({
          message: {
            token: registrationToken,
            // The app checks account, installation and expiry before displaying a data message.
            data: { ...alert, expiresAt: String(alert.expiresAt) },
            android: {
              priority: 'high',
              ttl: `${Math.max(0, Math.min(3600, Math.ceil((alert.expiresAt - Date.now()) / 1000)))}s`,
            },
          },
        }),
      },
    )
    if (response.ok) return
    if (response.status === 401 && token?.value === bearer) token = undefined
    const result = errorSchema.safeParse(await response.json().catch(() => undefined))
    if (result.success && result.data.error.details.some(item => item.errorCode === 'UNREGISTERED')) {
      throw pushFailure(410)
    }
    throw pushFailure([401, 404, 410].includes(response.status) ? 502 : response.status)
  }
}

let configuredSender: Promise<ReturnType<typeof createFcmSender>> | undefined
export function fcmConfigured() {
  return !!process.env.POSTROOM_FCM_SERVICE_ACCOUNT_FILE
}
async function loadFcmSender(path: string) {
  try {
    const credentials = credentialsSchema.parse(JSON.parse(await readFile(path, 'utf8')))
    if (createPrivateKey(credentials.private_key).asymmetricKeyType !== 'rsa') throw new Error()
    return createFcmSender(credentials)
  } catch {
    throw createError({
      statusCode: 503,
      message: 'The server could not load its Firebase Cloud Messaging credentials.',
    })
  }
}
export async function fcmSender() {
  const path = process.env.POSTROOM_FCM_SERVICE_ACCOUNT_FILE
  if (!path) {
    throw createError({
      statusCode: 503,
      message: 'This Postroom server has not enabled Firebase Cloud Messaging.',
    })
  }
  configuredSender ??= loadFcmSender(path).catch(error => {
    configuredSender = undefined
    throw error
  })
  return await configuredSender
}
