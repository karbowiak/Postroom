// A drag handle between two panes, the reference's PaneResizer: drag to resize, arrow keys to
// nudge (Shift for larger steps), double-click to restore the default width. It also serves as the
// gap between the panes, so a row of panes with resizers needs no `gap` of its own.
import { signal, View } from 'nsh'
import type { Accessor } from 'nsh'

export interface PaneResizerProps {
  label: string
  width: Accessor<number>
  min: number
  max: number
  /** Sets the pane's width (the caller clamps and keeps it). */
  set: (width: number) => void
  reset: () => void
  testID?: string
}

const doubleClickMs = 350

export function PaneResizer(props: PaneResizerProps) {
  const dragging = signal(false)
  let start = { x: 0, width: 0 }
  let moved = false
  let lastRelease = 0
  // nsh has no separator role: an adjustable value is the closest, and screen readers can step it.
  return <View role="adjustable" focusable testID={props.testID} accessibilityLabel={props.label}
    accessibilityValue={{ min: props.min, max: props.max, now: Math.round(props.width()) }}
    accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
    onAccessibilityAction={event => props.set(props.width() + (event.actionName === 'increment' ? 16 : -16))}
    onStartShouldSetResponder={() => true}
    onResponderGrant={event => { start = { x: event.pageX, width: props.width() }; moved = false; dragging.set(true) }}
    onResponderMove={event => {
      const dx = event.pageX - start.x
      if (Math.abs(dx) > 1) moved = true
      props.set(start.width + dx)
    }}
    onResponderRelease={event => {
      dragging.set(false)
      if (moved) return
      // Two releases without movement close together are a double-click: restore the default.
      if (event.timestamp - lastRelease < doubleClickMs) props.reset()
      lastRelease = event.timestamp
    }}
    onResponderTerminate={() => dragging.set(false)}
    onPress={event => { if (event.clickCount === 2) props.reset() }}
    onKeyDown={event => {
      const step = event.modifiers.shift ? 48 : 16
      if (event.key === 'ArrowLeft') props.set(props.width() - step)
      else if (event.key === 'ArrowRight') props.set(props.width() + step)
      else if (event.key === 'Home') props.set(props.min)
      else if (event.key === 'End') props.set(props.max)
    }}
    // Shift takes bigger steps: its arrows are captured too, or macOS beeps after the step.
    captureKeys={['ArrowLeft', 'ArrowRight', 'shift+ArrowLeft', 'shift+ArrowRight', 'Home', 'End']}
    class="group w-3 self-stretch items-center justify-center focus-visible:outline-none" style={{ cursor: 'col-resize' }}>
    <View class={'w-0.5 h-10 rounded-full group-hover:bg-primary/60 group-focus:bg-primary ' + (dragging() ? 'bg-primary' : 'bg-transparent')} />
  </View>
}
