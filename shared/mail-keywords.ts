export function mailTagKeyword(tag: { id: number; name: string; imap_keyword?: string | null }) {
  if (tag.imap_keyword) return tag.imap_keyword
  const slug =
    tag.name
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/gi, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 45) || 'label'
  return 'Postroom-' + slug + '-' + tag.id
}
