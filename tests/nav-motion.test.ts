import { effectScope, nextTick, ref } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useNavMotion } from '../app/composables/useNavMotion'

afterEach(() => vi.useRealTimers())

describe('useNavMotion', () => {
  it('pushes when going deeper, pops on the way back, and clears itself', async () => {
    vi.useFakeTimers()
    const deeper = ref(false)
    const scope = effectScope()
    const motion = scope.run(() => useNavMotion(() => deeper.value))!
    expect(motion.value).toBeUndefined()

    deeper.value = true
    await nextTick()
    expect(motion.value).toBe('push')
    vi.advanceTimersByTime(400)
    expect(motion.value).toBeUndefined()

    deeper.value = false
    await nextTick()
    expect(motion.value).toBe('pop')
    scope.stop()
  })
})
