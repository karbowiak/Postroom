// Back and Forward by a two-finger touchpad swipe (shell/swipe.ts).
import { expect, test } from 'nsh/test'
import { SWIPE_PAUSE, swipeHistory } from '../shell/swipe'

function swiper() {
  let clock = 0
  const moves: string[] = []
  const wheel = swipeHistory(() => moves.push('back'), () => moves.push('forward'), () => clock)
  const swipe = (x: number, y = 0, deltaMode: 'points' | 'lines' = 'points') => {
    clock += 16
    wheel({ delta: { x, y }, deltaMode })
  }
  return { moves, swipe, pause: () => { clock += SWIPE_PAUSE + 1 } }
}

test('a swipe to the right goes back once, its momentum included', () => {
  const { moves, swipe } = swiper()
  for (let i = 0; i < 20; i++) swipe(-15)
  expect(moves).toEqual(['back'])
})

test('a pause ends a swipe, and a swipe to the left goes forward', () => {
  const { moves, swipe, pause } = swiper()
  for (let i = 0; i < 10; i++) swipe(-15)
  pause()
  for (let i = 0; i < 10; i++) swipe(15)
  expect(moves).toEqual(['back', 'forward'])
})

test('scrolling, a short sideways move and a mouse wheel do not count', () => {
  const { moves, swipe, pause } = swiper()
  for (let i = 0; i < 20; i++) swipe(-8, 30)
  pause()
  for (let i = 0; i < 5; i++) swipe(-15)
  pause()
  for (let i = 0; i < 20; i++) swipe(-15, 0, 'lines')
  expect(moves).toEqual([])
})
