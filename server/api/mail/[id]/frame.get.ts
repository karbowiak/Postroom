import { sessionById, sessionByToken } from '../../../lib/browser-sessions'
import { frameHeaders, takeFrame } from '../../../lib/mail-render/frame-delivery'

export default defineEventHandler(async event => {
  setHeader(event, 'Referrer-Policy', 'no-referrer')
  const cookie = getCookie(event, 'imapmcp_session')
  // Chromium omits the cookie in a credentialless iframe. If one arrives, it must match.
  const viewer = cookie === undefined ? undefined : ((await sessionByToken(cookie))?.account_id ?? '')
  const frame = takeFrame(getQuery(event).t, positiveIntegerParam(event), viewer)
  if (!frame || (await sessionById(frame.sessionHash))?.account_id !== frame.accountId) {
    setResponseStatus(event, 404)
    return ''
  }
  setHeaders(event, frameHeaders(frame.external))
  return frame.document
})
