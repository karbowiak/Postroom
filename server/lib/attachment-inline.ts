/**
 * An inline image is part of the message body, such as a signature logo: an image with a Content-ID
 * that the HTML part shows. The reader renders it in the body, so it is not a file of its own.
 */
export type StoredAttachment = {
  index?: number
  filename?: string
  contentType?: string
  size?: number
  inline?: boolean
}
const isImage = (type: string | undefined) => !!type && type.toLowerCase().startsWith('image/')
const bareCid = (cid: string) => cid.trim().replace(/^<|>$/g, '').toLowerCase()

/** At sync, with the parsed message: the HTML references the Content-ID, or the image sits in multipart/related. */
export function syncedInline(
  file: { contentType?: string; cid?: string; related?: boolean },
  html: string | false | undefined,
) {
  if (!isImage(file.contentType) || !file.cid) return false
  if (file.related) return true
  return !!html && html.toLowerCase().includes(`cid:${bareCid(file.cid)}`)
}

/** One node of an IMAP BODYSTRUCTURE, as ImapFlow returns it. */
export type BodyPart = {
  type?: string
  id?: string
  parameters?: Record<string, string>
  dispositionParameters?: Record<string, string>
  childNodes?: BodyPart[]
}
type InlinePart = { type: string; filename: string }

/**
 * The inline images of a message from its BODYSTRUCTURE alone. Without the HTML text, an image with a
 * Content-ID inside multipart/related stands for one the HTML shows; that is how mail clients send it.
 */
export function structureInlineParts(node: BodyPart | undefined, related = false): InlinePart[] {
  if (!node) return []
  const type = (node.type || '').toLowerCase()
  if (node.childNodes?.length) {
    return node.childNodes.flatMap(child =>
      structureInlineParts(child, related || type === 'multipart/related'),
    )
  }
  if (!related || !isImage(type) || !node.id) return []
  const filename = node.dispositionParameters?.filename || node.parameters?.name || 'attachment'
  return [{ type, filename }]
}

/** Marks each stored attachment inline or not, matching inline parts by type and file name, then by type. */
export function markInline(attachments: StoredAttachment[], parts: InlinePart[]) {
  const marked = attachments.map(file => ({ ...file, inline: false }))
  const taken = new Set<number>()
  const match = (part: InlinePart, byName: boolean) =>
    marked.findIndex(
      (file, at) =>
        !taken.has(at) &&
        isImage(file.contentType) &&
        (file.contentType || '').toLowerCase() === part.type &&
        (!byName || (file.filename || 'attachment') === part.filename),
    )
  for (const part of parts) {
    let at = match(part, true)
    if (at < 0) at = match(part, false)
    if (at < 0) continue
    taken.add(at)
    marked[at]!.inline = true
  }
  return marked
}

/** Messages with an image attachment that has no inline mark yet. The 0018 partial index uses the same text. */
export const uncheckedInlineSQL = (alias = 'm') =>
  `jsonb_path_exists(${alias}.attachments, '$[*] ? (!exists(@.inline) && @.contentType like_regex "^image/" flag "i")')`
