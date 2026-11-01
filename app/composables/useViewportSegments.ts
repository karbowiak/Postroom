import { paneSegments, type ViewportSegment } from '~/utils/viewport-segments'
import { onMounted, onBeforeUnmount, watch, type Ref } from 'vue'

/** Progressive enhancement: ordinary responsive CSS remains the fallback everywhere. */
export function useViewportSegments(root: Readonly<Ref<HTMLElement | null>>) {
  let dispose = () => {}
  onMounted(() => {
    const viewport = (window as unknown as { viewport?: { segments?: readonly ViewportSegment[] } }).viewport
    const posture = (navigator as Navigator & { devicePosture?: EventTarget }).devicePosture
    function update() {
      const element = root.value
      if (!element) return
      const rect = element.getBoundingClientRect()
      const css = getComputedStyle(element)
      const layout = paneSegments(viewport?.segments || [], {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        scale: rect.width / element.offsetWidth || 1,
        paddingLeft: parseFloat(css.paddingLeft) || 0,
        paddingRight: parseFloat(css.paddingRight) || 0,
        paddingTop: parseFloat(css.paddingTop) || 0,
        paddingBottom: parseFloat(css.paddingBottom) || 0,
        gap: parseFloat(css.getPropertyValue('--pane-gap')) || 12,
      })
      if (layout) {
        element.dataset.viewportSegments = layout.direction
        element.style.setProperty('--segment-first-size', `${layout.firstSize}px`)
        element.style.setProperty('--segment-gap', `${layout.gap}px`)
      } else {
        delete element.dataset.viewportSegments
        element.style.removeProperty('--segment-first-size')
        element.style.removeProperty('--segment-gap')
      }
    }
    const observer = new ResizeObserver(update)
    const unwatch = watch(
      root,
      element => {
        observer.disconnect()
        if (element) observer.observe(element)
        update()
      },
      { immediate: true, flush: 'post' },
    )
    window.addEventListener('resize', update)
    window.visualViewport?.addEventListener('resize', update)
    posture?.addEventListener('change', update)
    dispose = () => {
      unwatch()
      observer.disconnect()
      window.removeEventListener('resize', update)
      window.visualViewport?.removeEventListener('resize', update)
      posture?.removeEventListener('change', update)
    }
  })
  onBeforeUnmount(() => dispose())
}
