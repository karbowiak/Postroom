const secrets = new Set<string>()
/** Keeps one secret out of logged and returned error messages, e.g. a groupware account password. */
export function rememberSecret(secret: string | undefined) {
  if (secret) secrets.add(secret)
}
export function redactionSecrets() {
  return secrets
}
