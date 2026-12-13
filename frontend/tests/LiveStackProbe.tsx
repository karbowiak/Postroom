// Test entry for tests/live-stack.test.tsx: whether the local live stack answers (scripts/live-proxy.ts
// on its default origin, in front of the backend's disposable mail fixture), and what this host's
// native fetch does with the session cookie when the request says `credentials: 'omit'` (api/http.ts
// noSessionCookie).
import { mount, signal, Text, View } from 'nsh'
import { noSessionCookie } from '../api/http'
import { liveStack } from './liveStack'

const stack = signal('checking')
const jar = signal('checking')

async function probe() {
  try {
    const options = await (await fetch(liveStack.server + '/api/auth/options')).json()
    if (!options || typeof options !== 'object' || !('signup' in options)) throw new Error('not Postroom')
  } catch {
    stack.set('down')
    jar.set('skipped')
    return
  }
  stack.set('up')
  // Sign in with the platform jar left out, then ask who is signed in without a Cookie header: a
  // host that kept the cookie anyway answers with the user.
  const login = await fetch(liveStack.server + '/api/auth/login', {
    method: 'POST', credentials: 'omit',
    headers: { 'content-type': 'application/json', origin: liveStack.server },
    body: JSON.stringify({ email: liveStack.email, password: liveStack.password }),
  })
  const cookie = login.headers.getSetCookie().map(line => line.split(';')[0]).join('; ')
  const bare = await (await fetch(liveStack.server + '/api/auth/session')).json()
  const sent = await (await fetch(liveStack.server + '/api/auth/session', { credentials: 'omit', headers: { cookie } })).json()
  // A Cookie header of a session that does not exist: a host that adds its jar's cookie, or prefers
  // it, still answers with the user.
  const placeholder = await (await fetch(liveStack.server + '/api/auth/session', { credentials: 'omit', headers: { cookie: noSessionCookie } })).json()
  const stranger = await (await fetch(liveStack.server + '/api/auth/session', { credentials: 'omit', headers: { cookie: 'imapmcp_session=' + 'x'.repeat(43) } })).json()
  await fetch(liveStack.server + '/api/auth/logout', { method: 'POST', credentials: 'omit', headers: { cookie, origin: liveStack.server } })
  jar.set([
    login.status === 200 && cookie.startsWith('imapmcp_session=') ? 'cookie-captured' : 'no-cookie-' + login.status,
    bare?.user ? 'platform-jar-kept-it' : 'platform-jar-empty',
    sent?.user ? 'manual-cookie-works' : 'manual-cookie-refused',
    stranger?.user ? 'jar-overrides-header' : 'header-wins',
    placeholder?.user ? 'jar-leaks' : 'no-session-sent',
  ].join(','))
}
void probe()

mount(() => <View class="flex-1">
  <Text>{'stack:' + stack()}</Text>
  <Text>{'jar:' + jar()}</Text>
</View>)
