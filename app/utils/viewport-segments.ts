export type ViewportSegment = { left: number; top: number; width: number; height: number }
export type SegmentContainer = ViewportSegment & {
  scale?: number
  paddingLeft: number
  paddingRight: number
  paddingTop: number
  paddingBottom: number
  gap: number
}

/** Map viewport coordinates into the pane's own box, including UI zoom and headers. */
export function paneSegments(segments: readonly ViewportSegment[], box: SegmentContainer) {
  if (segments.length !== 2) return null
  const [first, second] = [...segments].sort((a, b) => a.top - b.top || a.left - b.left) as [
    ViewportSegment,
    ViewportSegment,
  ]
  const horizontal = first.left + first.width <= second.left && first.top === second.top
  const vertical = first.top + first.height <= second.top && first.left === second.left
  if (!horizontal && !vertical) return null
  const scale = box.scale || 1
  const edge = horizontal ? first.left + first.width : first.top + first.height
  const start = horizontal ? box.left : box.top
  const secondStart = horizontal ? second.left : second.top
  const size = (horizontal ? box.width : box.height) / scale
  const padding = horizontal ? box.paddingLeft : box.paddingTop
  const endPadding = horizontal ? box.paddingRight : box.paddingBottom
  const gap = (secondStart - edge) / scale + box.gap
  const firstSize = (edge - start) / scale - padding - box.gap / 2
  if (
    !Number.isFinite(firstSize + gap + size) ||
    firstSize < 1 ||
    size - padding - endPadding - firstSize - gap < 1
  ) {
    return null
  }
  return { direction: horizontal ? ('horizontal' as const) : ('vertical' as const), firstSize, gap }
}
