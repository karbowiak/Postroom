import { Image } from 'bun'
import { crc32 } from 'node:zlib'
import sharp from 'sharp'
import { rasterImageType } from './mail-render/media'

export const photoInputBytes = 3 * 1024 * 1024
export const photoPixels = 20_000_000
export const photoEdge = 480
export const photoBytes = 48 * 1024
export const photoTypes: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/webp'])

// Keep the codec occupied until its native work settles, even when the caller's deadline expires.
let busy = false
export async function decodeCardPhotos<T>(work: (signal: AbortSignal) => Promise<T>) {
  if (busy) return
  busy = true
  const signal = AbortSignal.timeout(2000)
  let abort: () => void = () => {}
  const timeout = new Promise<undefined>(resolve => {
    abort = () => resolve(undefined)
    signal.addEventListener('abort', abort, { once: true })
  })
  const running = work(signal).finally(() => {
    busy = false
    signal.removeEventListener('abort', abort)
  })
  return await Promise.race([running, timeout])
}

/** Check chunk boundaries and CRCs, including the end marker that Bun's decoder can skip. */
export function staticPng(data: Buffer) {
  for (let at = 8; at + 12 <= data.length;) {
    const length = data.readUInt32BE(at)
    const end = at + length + 8
    if (end + 4 > data.length) return false
    const chunk = data.toString('latin1', at + 4, at + 8)
    if (['acTL', 'fcTL', 'fdAT'].includes(chunk)) return false
    if (crc32(data.subarray(at + 4, end)) !== data.readUInt32BE(end)) return false
    if (chunk === 'IEND') return length === 0 && end + 4 === data.length
    at = end + 4
  }
  return false
}

function staticWebp(data: Buffer, derivative = false) {
  if (data.readUInt32LE(4) !== data.length - 8) return false
  let at = 12
  while (at + 8 <= data.length) {
    const chunk = data.toString('latin1', at, at + 4)
    const length = data.readUInt32LE(at + 4)
    const start = at + 8
    at = start + length + (length % 2)
    if (at > data.length || chunk === 'ANIM' || chunk === 'ANMF') return false
    if (chunk === 'VP8X' && (length !== 10 || (data[start]! & 2) !== 0)) return false
    if (derivative && !['VP8X', 'ALPH', 'VP8 ', 'VP8L'].includes(chunk)) return false
  }
  return at === data.length
}

function completeStaticImage(data: Buffer, type: string) {
  if (type === 'image/png') return staticPng(data)
  if (type === 'image/webp') return staticWebp(data)
  return data.readUInt16BE(data.length - 2) === 0xffd9
}

export async function cardPhoto(data: Buffer, type: string) {
  if (data.length < 24 || data.length > photoInputBytes || !photoTypes.has(type)) return
  if (rasterImageType(data) !== type || !completeStaticImage(data, type)) return
  try {
    const source = new Image(data, { maxPixels: photoPixels, autoOrient: true })
    const { width, height } = await source.metadata()
    if (
      Math.max(width, height) < 96 ||
      Math.min(width, height) < 72 ||
      Math.max(width, height) > 5 * Math.min(width, height) ||
      width * height > photoPixels
    ) {
      return
    }
    // Validate the entire stream. Bun can recover some damaged JPEGs by filling missing pixels.
    await sharp(data, { limitInputPixels: photoPixels, failOn: 'warning' }).stats()
    const image = await source
      .resize(photoEdge, photoEdge, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 68 })
      .buffer()
    if (!image.length || image.length > photoBytes || !staticWebp(image, true)) return
    if (Math.max(source.width, source.height) > photoEdge || Math.min(source.width, source.height) < 1) return
    return { image, width: source.width, height: source.height }
  } catch {
    // A corrupt or unsupported attachment still belongs to the message.
    return
  }
}
