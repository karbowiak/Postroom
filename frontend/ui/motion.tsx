// Entrances: a view that plays a motion when it appears (nsh's createMotion). Remount it (a key in
// an expression) to play again: a calendar grid per period, a card per event.
import { View } from 'nsh'
import { createMotion } from 'nsh'
import type { MotionName, MotionSpec } from 'nsh'
import { motionReduced } from './look'

/** Slides in from the side a period change came from: next from the right, previous from the left. */
export const slideFrom = (direction: number, distance = 28): MotionSpec => ({
  keyframes: { opacity: [direction ? 0.35 : 0, 1], translateX: [direction * distance, 0], scale: [direction ? 1 : 0.985, 1] },
  duration: 240, easing: 'easeOut',
})
/** A card that pops in beside what was pressed. */
export const popCard: MotionSpec = { keyframes: { opacity: [0, 1], scale: [0.96, 1], translateY: [4, 0] }, duration: 170, easing: 'easeOut' }
/** A list that settles in when its content changes. */
export const riseIn: MotionSpec = { keyframes: { opacity: [0, 1], translateY: [6, 0] }, duration: 200, easing: 'easeOut' }

/** With the account's Reduce motion it appears in place. */
export function Enter(props: { motion: MotionName | MotionSpec; class?: string; testID?: string; children?: any }) {
  const motion = motionReduced() ? null : createMotion({ enter: props.motion })
  return <View testID={props.testID} class={props.class} style={motion?.style}>{props.children}</View>
}
