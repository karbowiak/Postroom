import { attachmentDisposition, rasterImageType } from './mail-render/media'

/** The type a preview can show, proved by the file signature rather than the sender's declared type. */
export function previewType(content: Buffer) {
  if (content.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf'
  return rasterImageType(content)
}

/**
 * Response headers for one attachment. A download is always an opaque `attachment`. A preview is
 * `inline` only for a PDF or a raster image: the browser's PDF viewer may render a PDF in a frame of
 * the app, and an image is a sandboxed document with no frame. Any other type cannot be previewed.
 */
export function attachmentHeaders(filename: string | undefined, content: Buffer, preview: boolean) {
  const name = filename || 'attachment'
  if (!preview) {
    return {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': attachmentDisposition(name),
    }
  }
  const type = previewType(content)
  if (!type) return null
  // Browsers do not run their PDF viewer in a sandboxed document, so a PDF gets frame rules only.
  return type === 'application/pdf'
    ? {
        'Content-Type': type,
        'Content-Disposition': attachmentDisposition(name, 'inline'),
        'Content-Security-Policy': "frame-ancestors 'self'",
        'X-Frame-Options': 'SAMEORIGIN',
      }
    : {
        'Content-Type': type,
        'Content-Disposition': attachmentDisposition(name, 'inline'),
        'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
      }
}
