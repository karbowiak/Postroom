// Reset and invite links an administrator sends (/login?reset=… or ?invite=…). On the web they open
// Sign in directly; on a native host the user pastes the link (or its token) into Forgot password.

/** A reset or invite token from a link: the `reset=` or `invite=` parameter, or the bare token pasted. */
export function linkToken(text: string, name: 'reset' | 'invite') {
  const value = text.trim()
  const match = value.match(new RegExp(`[?&]${name}=([^&#\\s]+)`))
  if (match) {
    try { return decodeURIComponent(match[1]!) } catch { return '' }
  }
  return /^[\w.~-]+$/.test(value) ? value : ''
}
