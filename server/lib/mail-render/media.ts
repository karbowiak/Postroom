// Decoding cost follows the pixel count, not the file size, so a small file can claim a huge canvas.
const maxPixels = 20_000_000
type Size = { width: number; height: number } | null
/** Width and height from the first JPEG start-of-frame segment. */
function jpegSize(data: Buffer): Size {
  let at = 2
  while (at + 9 < data.length) {
    if (data[at] !== 0xff) return null
    const marker = data[at + 1]!
    // Image data or the end of the file before any frame header: not a usable JPEG.
    if (marker === 0xda || marker === 0xd9) return null
    // Fill bytes, and standalone markers that carry no length.
    if (marker === 0xff || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += marker === 0xff ? 1 : 2
      continue
    }
    // SOF0 to SOF15, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: data.readUInt16BE(at + 5), width: data.readUInt16BE(at + 7) }
    }
    at += 2 + data.readUInt16BE(at + 2)
  }
  return null
}
/** Canvas size from the first WebP chunk: lossy VP8, lossless VP8L or extended VP8X. */
function webpSize(data: Buffer): Size {
  const chunk = data.subarray(12, 16).toString('ascii')
  if (
    chunk === 'VP8 ' &&
    data.length >= 30 &&
    data.subarray(23, 26).equals(Buffer.from([0x9d, 0x01, 0x2a]))
  ) {
    return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff }
  }
  if (chunk === 'VP8L' && data.length >= 25 && data[20] === 0x2f) {
    const bits = data.readUInt32LE(21)
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8X' && data.length >= 30) {
    return { width: data.readUIntLE(24, 3) + 1, height: data.readUIntLE(27, 3) + 1 }
  }
  return null
}
/**
 * The largest AVIF image spatial extent. Every item (grid, tiles, alpha) has an ispe property; the
 * scan takes all of them, so a small decoy box cannot hide a large real one.
 */
function avifSize(data: Buffer): Size {
  let size: Size = null
  for (let at = data.indexOf('ispe'); at >= 4 && at + 16 <= data.length; at = data.indexOf('ispe', at + 4)) {
    const width = data.readUInt32BE(at + 8)
    const height = data.readUInt32BE(at + 12)
    if (!size || width * height > size.width * size.height) size = { width, height }
  }
  return size
}
const formats: { type: string; matches: (data: Buffer) => boolean; size: (data: Buffer) => Size }[] = [
  {
    type: 'image/png',
    matches: data => data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    size: data => (data.length < 24 ? null : { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }),
  },
  {
    type: 'image/jpeg',
    matches: data => data.subarray(0, 3).equals(Buffer.from([255, 216, 255])),
    size: jpegSize,
  },
  {
    type: 'image/gif',
    matches: data => /^GIF8[79]a$/.test(data.subarray(0, 6).toString('ascii')),
    size: data => (data.length < 10 ? null : { width: data.readUInt16LE(6), height: data.readUInt16LE(8) }),
  },
  {
    type: 'image/webp',
    matches: data =>
      data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP',
    size: webpSize,
  },
  {
    type: 'image/avif',
    matches: data =>
      data.subarray(4, 8).toString('ascii') === 'ftyp' &&
      /avif|avis/.test(data.subarray(8, 32).toString('ascii')),
    size: avifSize,
  },
]
/** The raster image type that the file signature proves, or null. SVG can carry script, so it never matches. */
export function rasterImageType(data: Buffer) {
  return formats.find(candidate => candidate.matches(data))?.type || null
}
export async function safeImage(data: Buffer) {
  if (!data.length || data.length > 3 * 1024 * 1024) throw new Error('Image size rejected')
  const format = formats.find(candidate => candidate.matches(data))
  if (!format) throw new Error('Only raster images are allowed')
  const size = format.size(data)
  if (!size || !size.width || !size.height || size.width * size.height > maxPixels) {
    throw new Error('Image dimensions rejected')
  }
  return `data:${format.type};base64,${data.toString('base64')}`
}
export function safeFont(data: Buffer) {
  const signature = data.subarray(0, 4).toString('ascii')
  const type = signature === 'wOF2' ? 'font/woff2' : signature === 'wOFF' ? 'font/woff' : null
  if (
    !type ||
    data.length < (signature === 'wOF2' ? 48 : 44) ||
    data.length > 2 * 1024 * 1024 ||
    data.readUInt32BE(8) !== data.length ||
    data.readUInt32BE(16) > 10 * 1024 * 1024
  ) {
    throw new Error('Font rejected')
  }
  return `data:${type};base64,${data.toString('base64')}`
}
/**
 * Content-Disposition for a download (RFC 6266). filename* carries the exact name in RFC 8187
 * encoding, which also escapes ' ( ) * !; filename is an ASCII fallback for older clients.
 */
export function attachmentDisposition(name: string, type: 'attachment' | 'inline' = 'attachment') {
  const fallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '') || 'attachment'
  const encoded = encodeURIComponent(name).replace(
    /['()*!]/g,
    char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encoded}`
}
