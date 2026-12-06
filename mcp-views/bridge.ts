import { record } from './elements'

const protocolVersion = '2026-01-26'

export function connectView(
  name: string,
  root: HTMLElement,
  show: (result: Record<string, unknown>) => void,
  status: (message: string) => void,
) {
  const host = window.parent
  const initializeId = 'postroom-initialize'
  let hostOrigin: string | undefined
  let previousSize = ''
  const send = (payload: Record<string, unknown>) => {
    host.postMessage({ jsonrpc: '2.0', ...payload }, hostOrigin ?? '*')
  }
  const resize = new ResizeObserver(() => {
    const { width, height } = root.getBoundingClientRect()
    const size = { width: Math.ceil(width), height: Math.ceil(height) }
    const dimensions = `${size.width}x${size.height}`
    if (dimensions === previousSize) return
    previousSize = dimensions
    send({ method: 'ui/notifications/size-changed', params: size })
  })
  const updateTheme = (context: unknown) => {
    const theme = record(context).theme
    if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme
  }

  function initialize(origin: string, result: unknown) {
    if (record(result).protocolVersion !== protocolVersion) {
      status('This host could not open the Postroom view.')
      return
    }
    hostOrigin = origin === 'null' ? '*' : origin
    updateTheme(record(result).hostContext)
    send({ method: 'ui/notifications/initialized' })
    resize.observe(root)
  }

  function onMessage(event: MessageEvent<unknown>) {
    if (event.source !== host) return
    const message = record(event.data)
    if (message.jsonrpc !== '2.0') return
    if (!hostOrigin) {
      if (message.id === initializeId) initialize(event.origin, message.result)
      return
    }
    if (hostOrigin !== '*' && event.origin !== hostOrigin) return
    const params = record(message.params)
    switch (message.method) {
      case 'ui/notifications/tool-result':
        if (params.isError) status('Postroom could not load this result.')
        else show(record(params.structuredContent))
        break
      case 'ui/notifications/tool-cancelled':
        status('The request was cancelled.')
        break
      case 'ui/notifications/host-context-changed':
        updateTheme(params)
        break
      case 'ping':
        send({ id: message.id, result: {} })
        break
      case 'ui/resource-teardown':
        send({ id: message.id, result: {} })
        window.removeEventListener('message', onMessage)
        resize.disconnect()
        break
    }
  }

  window.addEventListener('message', onMessage)
  send({
    id: initializeId,
    method: 'ui/initialize',
    params: {
      protocolVersion,
      appInfo: { name, version: '1.0.0' },
      appCapabilities: { availableDisplayModes: ['inline'] },
    },
  })
}
