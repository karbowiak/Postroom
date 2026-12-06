/** Kinds of mail attachments in the files library, in filter order; `other` matches the rest. */
export const mailFileKinds = ['pdf', 'image', 'document', 'spreadsheet', 'archive', 'other'] as const
export type MailFileKind = (typeof mailFileKinds)[number]
export const mailFileKindLabels: Record<MailFileKind, string> = {
  pdf: 'PDFs',
  image: 'Images',
  document: 'Documents',
  spreadsheet: 'Spreadsheets',
  archive: 'Archives',
  other: 'Other files',
}
export const mailFileKindIcons: Record<MailFileKind, string> = {
  pdf: 'i-lucide-file-text',
  image: 'i-lucide-file-image',
  document: 'i-lucide-file-type',
  spreadsheet: 'i-lucide-file-spreadsheet',
  archive: 'i-lucide-file-archive',
  other: 'i-lucide-file',
}
/** Media types (a trailing `/` matches the whole family) and file name extensions of each kind. */
export const mailFileKindRules: Record<
  Exclude<MailFileKind, 'other'>,
  { types: string[]; extensions: string[] }
> = {
  pdf: { types: ['application/pdf', 'application/x-pdf'], extensions: ['pdf'] },
  image: {
    types: ['image/'],
    extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'heic', 'heif', 'tif', 'tiff', 'bmp', 'svg'],
  },
  document: {
    types: [
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.oasis.opendocument.text',
      'application/rtf',
      'text/rtf',
      'text/plain',
      'text/markdown',
      'application/vnd.apple.pages',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/vnd.oasis.opendocument.presentation',
    ],
    extensions: ['doc', 'docx', 'odt', 'rtf', 'txt', 'md', 'pages', 'ppt', 'pptx', 'odp', 'key'],
  },
  spreadsheet: {
    types: [
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.oasis.opendocument.spreadsheet',
      'application/vnd.apple.numbers',
      'text/csv',
      'text/tab-separated-values',
    ],
    extensions: ['xls', 'xlsx', 'ods', 'numbers', 'csv', 'tsv'],
  },
  archive: {
    types: [
      'application/zip',
      'application/x-zip-compressed',
      'application/x-7z-compressed',
      'application/x-rar-compressed',
      'application/vnd.rar',
      'application/gzip',
      'application/x-gzip',
      'application/x-tar',
      'application/x-bzip2',
      'application/x-xz',
    ],
    extensions: ['zip', '7z', 'rar', 'gz', 'tgz', 'tar', 'bz2', 'xz'],
  },
}
/** The kind of one attachment; the server applies the same rules in SQL. */
export function mailFileKind(contentType: string, filename: string): MailFileKind {
  const type = contentType.toLowerCase()
  const extension = /\.([^.]+)$/.exec(filename)?.[1]?.toLowerCase() || ''
  for (const kind of mailFileKinds) {
    if (kind === 'other') break
    const rule = mailFileKindRules[kind]
    if (
      rule.types.some(candidate =>
        candidate.endsWith('/') ? type.startsWith(candidate) : type === candidate,
      ) ||
      rule.extensions.includes(extension)
    ) {
      return kind
    }
  }
  return 'other'
}
/** Mail folders the files library can show; Junk is never one of them. */
export const mailFileFolders = ['inbox', 'sent', 'archive', 'other', 'trash'] as const
export type MailFileFolder = (typeof mailFileFolders)[number]
export const mailFileSorts = ['date', 'name', 'size'] as const
const previewImages = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif']
/**
 * How the preview dialog can show an attachment: PDFs in the browser's viewer, common raster images
 * in an image element. The server checks the file signature again before it serves either.
 */
export function mailFilePreview(contentType: string, filename: string): 'pdf' | 'image' | null {
  const kind = mailFileKind(contentType, filename)
  if (kind === 'pdf') return 'pdf'
  if (kind !== 'image') return null
  const type = contentType.toLowerCase().replace(/^image\//, '')
  const extension = /\.([^.]+)$/.exec(filename)?.[1]?.toLowerCase() || ''
  return previewImages.includes(type) || previewImages.includes(extension) ? 'image' : null
}
