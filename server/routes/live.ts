import { defineWebSocketHandler } from 'h3'
import { socketIdentity, socketOpen, socketMessage, socketClose } from '../lib/live-socket'
export default defineWebSocketHandler({
  async upgrade(request) {
    const result = await socketIdentity(request)
    if (result.status !== 200) return new Response('Live connection denied', { status: result.status })
  },
  open: socketOpen,
  message: socketMessage,
  close: socketClose,
  error: socketClose,
})
