import { ref, type Ref } from 'vue'

export function useDropTarget<Key extends string | number, Payload>(drag: {
  accepts: (event: DragEvent) => boolean
  read: (event: DragEvent) => Payload | null
}) {
  const target: Ref<Key | null> = ref(null)
  function leave() {
    target.value = null
  }
  function over(event: DragEvent, key: Key, allowed = true) {
    if (!allowed || !drag.accepts(event)) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    target.value = key
  }
  function drop(event: DragEvent, handler: (payload: Payload) => void, allowed = true) {
    leave()
    if (!allowed) return
    const payload = drag.read(event)
    if (payload === null) return
    event.preventDefault()
    handler(payload)
  }
  return { target, over, leave, drop }
}
