export async function safeImage(data: Buffer) {
  if (!data.length || data.length > 3 * 1024 * 1024) throw new Error('Image size rejected')
  let type: string | undefined
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    if (data.length < 24 || data.readUInt32BE(16) * data.readUInt32BE(20) > 20_000_000) {
      throw new Error('Image dimensions rejected')
    }
    type = 'image/png'
  } else if (data.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) {
    type = 'image/jpeg'
  } else if (/^GIF8[79]a$/.test(data.subarray(0, 6).toString('ascii'))) {
    if (data.length < 10 || data.readUInt16LE(6) * data.readUInt16LE(8) > 20_000_000) {
      throw new Error('Image dimensions rejected')
    }
    type = 'image/gif'
  } else if (
    data.subarray(0, 4).toString('ascii') === 'RIFF' &&
    data.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    type = 'image/webp'
  } else if (
    data.subarray(4, 8).toString('ascii') === 'ftyp' &&
    /avif|avis/.test(data.subarray(8, 32).toString('ascii'))
  ) {
    type = 'image/avif'
  }
  if (!type) throw new Error('Only raster images are allowed')
  return `data:${type};base64,${data.toString('base64')}`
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
