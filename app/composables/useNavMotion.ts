import { onScopeDispose, ref, watch } from 'vue'

/** How long the class stays: the slowest page motion plus a frame. */
const motionWindow = 360

/**
 * A short-lived `push` or `pop` while a phone page change runs: going deeper (a message, a
 * settings section) pushes, coming back pops. The class is set only by a change, so nothing moves
 * on the first paint (docs/design.md: Motion).
 */
export function useNavMotion(deeper: () => boolean) {
  const motion = ref<'push' | 'pop'>()
  let timer: ReturnType<typeof setTimeout> | undefined
  watch(deeper, (now, before) => {
    if (now === before) return
    motion.value = now ? 'push' : 'pop'
    clearTimeout(timer)
    timer = setTimeout(() => (motion.value = undefined), motionWindow)
  })
  onScopeDispose(() => clearTimeout(timer))
  return motion
}
