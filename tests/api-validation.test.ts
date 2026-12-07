import { defaultMailPreferences } from '../shared/mail'
import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import { defineEventHandler, readBody } from 'h3'
import { validateInput } from '../server/utils/validation'
import { defaultAppearance } from '../shared/appearance'
import { requestEvent } from './helpers/http'
import * as ai from '../server/lib/ai'
import * as mail from '../server/lib/mail-preferences'
import * as appearance from '../server/lib/appearance'
import * as drafts from '../server/lib/mail-draft-create'
import * as auth from '../server/lib/auth'

vi.stubGlobal('defineEventHandler', defineEventHandler)
vi.stubGlobal('readBody', readBody)
vi.stubGlobal('validateInput', validateInput)
afterAll(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
beforeEach(() => vi.clearAllMocks())

const rateLimit = vi.spyOn(auth, 'rateLimit').mockResolvedValue(undefined)
const aiBody = {
  enabled: true,
  baseUrl: 'http://localhost:11434',
  model: 'fixture',
  autoApply: false,
  threshold: 0.8,
  maxCharacters: 4000,
}
const routes = [
  {
    path: '/api/settings/mail',
    handler: (await import('../server/api/settings/mail.put')).default,
    delegate: vi.spyOn(mail, 'saveMailPreferences').mockResolvedValue(defaultMailPreferences),
    valid: { sendDelay: 5 },
    expected: [{ sendDelay: 5 }],
    invalid: { sendDelay: 31 },
    issue: 'sendDelay',
  },
  {
    path: '/api/settings/ai',
    handler: (await import('../server/api/settings/ai.put')).default,
    delegate: vi.spyOn(ai, 'saveAISettings').mockImplementation(vi.fn()),
    valid: aiBody,
    expected: [
      {
        ...aiBody,
        provider: 'ollama',
        engine: 'decision',
        extraction: { enabled: false, model: null },
        senderMemory: true,
        senderMemoryMin: 3,
      },
    ],
    invalid: { ...aiBody, threshold: 2 },
    issue: 'threshold',
  },
  {
    path: '/api/settings/appearance',
    handler: (await import('../server/api/settings/appearance.put')).default,
    delegate: vi.spyOn(appearance, 'saveAppearance').mockResolvedValue(defaultAppearance),
    valid: {},
    expected: [defaultAppearance],
    invalid: { accentCustom: 'bad' },
    issue: 'accentCustom',
  },
  {
    path: '/api/mail/drafts',
    handler: (await import('../server/api/mail/drafts/index.post')).default,
    delegate: vi.spyOn(drafts, 'createDraft').mockImplementation(vi.fn()),
    valid: {},
    expected: ['new', undefined, undefined],
    invalid: { mode: 'later' },
    issue: 'mode',
  },
]

function eventFor(path: string, value: unknown) {
  const body = Buffer.from(JSON.stringify(value))
  const event = requestEvent(
    new Request('http://fixture.test' + path, {
      method: path.endsWith('drafts') ? 'POST' : 'PUT',
      headers: { 'content-type': 'application/json', 'content-length': String(body.length) },
    }),
  )
  event.node.req.push(body)
  event.node.req.push(null)
  return event
}

it.each(routes)(
  'validates $path before delegating',
  async ({ path, handler, delegate, valid, expected, invalid, issue }) => {
    const rejected = eventFor(path, invalid)
    await expect(handler(rejected)).rejects.toMatchObject({
      statusCode: 400,
      message: 'Invalid request parameters',
      data: { issues: [{ path: [issue], message: expect.any(String) }] },
    })
    expect(delegate).not.toHaveBeenCalled()
    const accepted = eventFor(path, valid)
    await handler(accepted)
    expect(delegate).toHaveBeenCalledExactlyOnceWith(...expected)
    if (path.endsWith('drafts')) {
      for (const event of [rejected, accepted]) {
        expect(rateLimit).toHaveBeenCalledWith(event, 'mail-drafts', 60, 60000)
      }
    }
  },
)
