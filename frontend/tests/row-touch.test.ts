// A swipeable row's press and long press under a moving finger (features/mail/swipe.tsx `rowTouch`).
import { expect, test } from 'nsh/test'
import type { GestureResponderEvent } from 'nsh'
import { rowTouch } from '../features/mail/swipe'

function row() {
  let clock = 1000
  const ran: string[] = []
  const touch = rowTouch(() => clock)
  const at = (x: number, y = 0) => ({ pageX: x, pageY: y }) as GestureResponderEvent
  return {
    touch, ran, at,
    press: touch.press(() => ran.push('press')),
    longPress: touch.longPress(() => ran.push('long')),
    wait: (ms: number) => { clock += ms },
  }
}

test('a tap and a long press held still both reach the row', () => {
  const r = row()
  r.touch.start(r.at(100))
  r.touch.end()
  r.press(undefined)
  r.wait(1000)
  r.touch.start(r.at(100))
  r.touch.move(r.at(103, 2))
  r.longPress(undefined)
  r.touch.end()
  expect(r.ran).toEqual(['press', 'long'])
})

test('a slow swipe neither selects nor opens the row', () => {
  const r = row()
  r.touch.start(r.at(200))
  r.touch.move(r.at(170))
  r.touch.swiped()
  // Android still reports the long press once half a second passes, and the press at the release.
  r.longPress(undefined)
  r.touch.end()
  r.press(undefined)
  expect(r.ran).toEqual([])
})

test('a long press keeps the swipe out of its touch and the tap at its release', () => {
  const r = row()
  r.touch.start(r.at(200))
  r.longPress(undefined)
  expect(r.touch.held()).toBe(true)
  r.touch.end()
  r.press(undefined)
  expect(r.ran).toEqual(['long'])
  r.wait(500)
  expect(r.touch.held()).toBe(false)
})

test('a press without a finger, after the touch has passed, always reaches the row', () => {
  const r = row()
  r.touch.start(r.at(200))
  r.touch.move(r.at(120))
  r.touch.end()
  r.wait(500)
  // A screen reader's activation or the keyboard's Enter.
  r.press(undefined)
  r.longPress(undefined)
  expect(r.ran).toEqual(['press', 'long'])
})
