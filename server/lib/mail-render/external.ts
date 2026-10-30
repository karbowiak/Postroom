import { isIP } from 'node:net'
import ipaddr from 'ipaddr.js'

export function publicAddress(address: string) {
  try {
    return ipaddr.process(address).range() === 'unicast'
  } catch {
    return false
  }
}
export function externalURL(value: string, base?: string) {
  const url = new URL(value, base)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.href.length > 8192 ||
    (url.port && url.port !== (url.protocol === 'https:' ? '443' : '80')) ||
    host === 'localhost' ||
    /\.(?:localhost|local|internal|lan|home)$/i.test(host) ||
    (isIP(host) && !publicAddress(host))
  ) {
    throw new Error('Resource address is not public HTTP(S)')
  }
  url.hash = ''
  return url
}
