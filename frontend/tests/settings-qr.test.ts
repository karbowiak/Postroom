// Unit tests for the authenticator QR reader (features/settings/sections/qr.tsx).
import { expect, test } from 'nsh/test'
import { parseQrSvg } from '../features/settings/sections/qr'
import { fixtureQrSvg } from '../fixtures/settings'

test('reads the qrcode crate path form and merges runs on a row', () => {
  const svg = '<?xml version="1.0" standalone="yes"?><svg xmlns="http://www.w3.org/2000/svg" version="1.1" width="80" height="80" viewBox="0 0 80 80" shape-rendering="crispEdges">'
    + '<path d="M0 0h80v80H0z" fill="#fff"/><path fill="#000" d="M8 8h8v8H8ZM16 8h8v8H16ZM40 8h8v8H40ZM8 16h8v8H8Z"/></svg>'
  const qr = parseQrSvg(svg)!
  expect(qr.width).toBe(80)
  expect(qr.height).toBe(80)
  expect(qr.rects).toEqual([{ x: 8, y: 8, w: 16, h: 8 }, { x: 40, y: 8, w: 8, h: 8 }, { x: 8, y: 16, w: 8, h: 8 }])
})

test('reads rect squares and skips the background', () => {
  const svg = '<svg width="40" height="40"><rect x="0" y="0" width="40" height="40" fill="#fff"/><rect x="4" y="4" width="4" height="4"/></svg>'
  expect(parseQrSvg(svg)!.rects).toEqual([{ x: 4, y: 4, w: 4, h: 4 }])
})

test('returns null for an empty or unreadable response', () => {
  expect(parseQrSvg('')).toBe(null)
  expect(parseQrSvg('<svg viewBox="0 0 10 10"></svg>')).toBe(null)
})

test('the fixture QR has finder patterns in the backend form', () => {
  const qr = parseQrSvg(fixtureQrSvg('SECRET'))!
  expect(qr.width).toBe(264)
  // The top-left finder's outer row: seven modules merged into one run.
  expect(qr.rects[0]).toEqual({ x: 32, y: 32, w: 56, h: 8 })
})
