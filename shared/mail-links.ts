export const nativeMailLinksFragment = '#postroom-native-links'

export type MailtoDraft = { to: string; cc: string; bcc: string; subject: string; text: string }

export function mailLinkUrl(href: unknown) {
  if (
    typeof href !== 'string' ||
    href.length > 8192 ||
    !/^(?:https?:\/\/|mailto:)/i.test(href) ||
    /[\s\p{Cc}]/u.test(href)
  ) {
    return null
  }
  try {
    const url = new URL(href)
    return url.username || url.password ? null : url
  } catch {
    return null
  }
}

/** The sandbox has an opaque origin. The exact window and render token identify it. */
export function mailFrameLink(event: MessageEvent, frame: Window | null, token: string): URL | null {
  if (!frame || event.source !== frame || event.origin !== 'null') return null
  const data: unknown = event.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const message = data as Record<string, unknown>
  if (Object.keys(message).length !== 3 || message.type !== 'postroom:mail-link' || message.token !== token) {
    return null
  }
  return mailLinkUrl(message.href)
}

/** Copy only draft fields. Recipients are shown to the user before sending. */
export function mailtoDraft(url: URL): MailtoDraft | null {
  if (url.protocol !== 'mailto:') return null
  try {
    // Unlike HTML form data, an RFC 6068 mailto URI uses a literal plus sign.
    const fields = new URLSearchParams(url.search.replaceAll('+', '%2B'))
    const header = (text: string) => text.replace(/\p{Cc}/gu, ' ').trim()
    const param = (name: string) => header(fields.get(name) || '')
    return {
      to: [header(decodeURIComponent(url.pathname)), param('to')].filter(Boolean).join(', '),
      cc: param('cc'),
      bcc: param('bcc'),
      subject: param('subject'),
      text: (fields.get('body') || '').replace(/\r\n?/g, '\n'),
    }
  } catch {
    return null
  }
}
