import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { H3Event } from 'h3'

/** A real Node event, matching the H3 version Nitro uses, without opening a listening socket. */
export function requestEvent(request: Request) {
  const url = new URL(request.url)
  const incoming = new IncomingMessage(new Socket())
  incoming.method = request.method
  incoming.url = url.pathname + url.search
  incoming.headers = { ...Object.fromEntries(request.headers), host: url.host }
  return new H3Event(incoming, new ServerResponse(incoming))
}
export function responseHeader(event: H3Event, name: string) {
  const value = event.node.res.getHeader(name)
  return Array.isArray(value) ? value.join(', ') : String(value ?? '')
}
