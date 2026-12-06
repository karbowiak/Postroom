export function formatFileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
/** The attachment route of one message; a preview asks for the inline form. */
export function attachmentUrl(messageId: number, index: number, preview = false) {
  return `/api/mail/${messageId}/attachments/${index}${preview ? '?preview=1' : ''}`
}
