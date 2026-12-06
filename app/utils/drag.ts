/** A private MIME type distinguishes each payload from text and other app drags. */
export function createDragType<T>(mime: string, decode: (value: unknown) => T | null) {
  function start(event: DragEvent, payload: T) {
    if (!event.dataTransfer) return
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData(mime, JSON.stringify(payload))
  }
  function accepts(event: DragEvent) {
    return event.dataTransfer?.types.includes(mime) ?? false
  }
  function read(event: DragEvent) {
    const raw = event.dataTransfer?.getData(mime)
    if (!raw) return null
    try {
      return decode(JSON.parse(raw))
    } catch {
      return null
    }
  }
  return { start, accepts, read }
}
