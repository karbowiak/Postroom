import type { Credentials } from './accounts'
const secrets = new Set<string>()
export function rememberSecrets(value: Credentials) {
  for (const secret of [
    value.mail.password,
    value.nextcloud?.password,
    value.smtp?.password,
    value.ai?.apiKey,
    value.groupware?.provider === 'nextcloud' ? value.groupware.nextcloud.password : undefined,
    value.groupware?.provider === 'generic' ? value.groupware.caldav?.password : undefined,
    value.groupware?.provider === 'generic' ? value.groupware.carddav?.password : undefined,
  ]) {
    if (secret) secrets.add(secret)
  }
}
/** Keeps one secret out of logged and returned error messages, e.g. a groupware account password. */
export function rememberSecret(secret: string | undefined) {
  if (secret) secrets.add(secret)
}
export function redactionSecrets() {
  return secrets
}
