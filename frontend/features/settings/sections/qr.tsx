// The authenticator QR code. The backend renders it as SVG (the `qrcode` crate: a white rect and
// one path of `M x y h w v h H x Z` squares). nsh has no inline SVG and its Image takes URLs or
// assets, so the squares are read from the markup and drawn as views, which works on every host.
import { View } from 'nsh'

export type QrModules = { width: number; height: number; rects: { x: number; y: number; w: number; h: number }[] }

const num = '(-?\\d+(?:\\.\\d+)?)'

/** The dark squares of a `qrcode`-style SVG, with runs on a row merged. Null when none are found. */
export function parseQrSvg(svg: string): QrModules | null {
  if (!svg) return null
  const box = svg.match(new RegExp(`viewBox="\\s*${num}[\\s,]+${num}[\\s,]+${num}[\\s,]+${num}\\s*"`))
  const width = box ? Number(box[3]) : Number(svg.match(new RegExp(`<svg[^>]*\\swidth="${num}`))?.[1])
  const height = box ? Number(box[4]) : Number(svg.match(new RegExp(`<svg[^>]*\\sheight="${num}`))?.[1])
  if (!(width > 0 && height > 0)) return null
  const found: QrModules['rects'] = []
  // Path squares: M x y h w v h H x Z (the crate's form), relative or absolute closing.
  for (const path of svg.matchAll(/<path[^>]*\sd="([^"]+)"[^>]*>/g)) {
    if (/fill="(#fff(fff)?|white)"/i.test(path[0])) continue
    for (const m of path[1]!.matchAll(new RegExp(`M\\s*${num}[\\s,]+${num}\\s*h\\s*${num}\\s*v\\s*${num}`, 'g'))) {
      found.push({ x: Number(m[1]), y: Number(m[2]), w: Number(m[3]), h: Number(m[4]) })
    }
  }
  // Plain rects, other than the full-size background.
  for (const rect of svg.matchAll(/<rect\b[^>]*>/g)) {
    const attr = (name: string) => rect[0].match(new RegExp(`\\s${name}="([^"]+)"`))?.[1]
    if (/^(#fff(fff)?|white)$/i.test(attr('fill') ?? '') || attr('width')?.endsWith('%')) continue
    const w = Number(attr('width')), h = Number(attr('height'))
    if (w > 0 && h > 0) found.push({ x: Number(attr('x') ?? 0), y: Number(attr('y') ?? 0), w, h })
  }
  if (!found.length) return null
  found.sort((a, b) => a.y - b.y || a.x - b.x)
  const rects: QrModules['rects'] = []
  for (const rect of found) {
    const last = rects[rects.length - 1]
    if (last && last.y === rect.y && last.h === rect.h && Math.abs(last.x + last.w - rect.x) < 1e-6) last.w += rect.w
    else rects.push({ ...rect })
  }
  return { width, height, rects }
}

/** The QR code drawn at `size` points, black on white. */
export function QrCode(props: { modules: QrModules; size: number; testID?: string }) {
  const scale = () => props.size / Math.max(props.modules.width, props.modules.height)
  return <View testID={props.testID} style={{ width: props.size, height: props.size, position: 'relative', backgroundColor: '#ffffff' }}>
    {/* Edges snap outward to whole points so neighbouring squares leave no hairlines. */}
    {props.modules.rects.map(rect => {
      const left = Math.floor(rect.x * scale()), top = Math.floor(rect.y * scale())
      return <View style={{
        position: 'absolute', left, top, width: Math.ceil((rect.x + rect.w) * scale()) - left, height: Math.ceil((rect.y + rect.h) * scale()) - top, backgroundColor: '#000000',
      }} />
    })}
  </View>
}
