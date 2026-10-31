export type MailShortcutKey = 'Escape' | 'j' | 'k'

/** A frame can request only these navigation keys, never arbitrary app actions. */
export function mailShortcutKey(data: unknown, token: string): MailShortcutKey | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const message = data as Record<string, unknown>
  if (
    Object.keys(message).length !== 3 ||
    message.type !== 'postroom:mail-shortcut' ||
    message.token !== token
  ) {
    return null
  }
  return message.key === 'Escape' || message.key === 'j' || message.key === 'k' ? message.key : null
}
