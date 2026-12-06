import { generateKeyPairSync, verify } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { createFcmSender } from '../server/lib/fcm-push'

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 })
const credentials = {
  type: 'service_account' as const,
  project_id: 'postroom-test',
  client_email: 'postroom@example.test',
  private_key: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
}
const alert = {
  id: 'incoming-1',
  accountId: 'account-1',
  title: 'Postroom',
  body: 'New mail in your Inbox.',
  url: '/mail/42',
  expiresAt: Date.now() + 60000,
}

describe('Firebase Cloud Messaging v1', () => {
  it('signs the token exchange and shares the cached token between concurrent sends', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return url.startsWith('https://oauth2.googleapis.com/')
        ? Response.json({ access_token: 'fixture-access-token', expires_in: 3600 })
        : Response.json({ name: 'projects/postroom-test/messages/1' })
    })
    const send = createFcmSender(credentials, request)
    await Promise.all([send('fixture-fcm-1', alert), send('fixture-fcm-2', alert)])
    expect(request).toHaveBeenCalledTimes(3)
    const exchange = calls[0]
    expect(exchange?.url).toBe('https://oauth2.googleapis.com/token')
    expect(exchange?.init?.redirect).toBe('error')
    const body = exchange?.init?.body as URLSearchParams
    expect(body.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')
    const [header, claims, signature] = body.get('assertion')!.split('.') as [string, string, string]
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({
      iss: credentials.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
    })
    expect(
      verify(
        'RSA-SHA256',
        Buffer.from(`${header}.${claims}`),
        keys.publicKey,
        Buffer.from(signature, 'base64url'),
      ),
    ).toBe(true)
    const delivery = calls[1]
    expect(delivery?.url).toBe('https://fcm.googleapis.com/v1/projects/postroom-test/messages:send')
    expect(delivery?.init?.headers).toMatchObject({ authorization: 'Bearer fixture-access-token' })
    expect(JSON.parse(String(delivery?.init?.body))).toEqual({
      message: {
        token: 'fixture-fcm-1',
        data: { ...alert, expiresAt: String(alert.expiresAt) },
        android: { priority: 'high', ttl: expect.stringMatching(/^\d+s$/) },
      },
    })
  })

  it('distinguishes unregistered devices from project errors and resets a rejected access token', async () => {
    const response = (status: number, errorCode?: string) =>
      Response.json({ error: { details: [{ errorCode }] } }, { status })
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ access_token: 'first', expires_in: 3600 }))
      .mockResolvedValueOnce(response(404))
      .mockResolvedValueOnce(response(401))
      .mockResolvedValueOnce(Response.json({ access_token: 'second', expires_in: 3600 }))
      .mockResolvedValueOnce(response(404, 'UNREGISTERED'))
    const send = createFcmSender(credentials, request)
    await expect(send('fixture-fcm-1', alert)).rejects.toMatchObject({ statusCode: 502 })
    await expect(send('fixture-fcm-1', alert)).rejects.toMatchObject({ statusCode: 502 })
    await expect(send('fixture-fcm-1', alert)).rejects.toMatchObject({ statusCode: 410 })
    expect(request.mock.calls[3]?.[0]).toBe('https://oauth2.googleapis.com/token')
  })
})
