// The top bar as the window's title bar on the desktops. nsh/base's TitleBar drags the window,
// double-clicks like the system's title bar, and pads itself where the system's window controls sit
// (left on macOS, right on Windows and Linux). In a browser there are no window controls: a plain row.
import { View, windowSize } from 'nsh'
import { TitleBar } from 'nsh/base'
import { isAvailable as desktop } from 'nsh/desktop'

/** The top bar's height, which is also the window's title bar height. */
export const topBarHeight = 56

/**
 * `outer` styles the bar (background, border); `inner` lays out its content. The inner row carries
 * the app's padding, so TitleBar's own padding around the window controls is never overridden.
 * `insets` hears that padding on each side (0 in a browser), so content can center on the window.
 */
export function WindowBar(props: { outer?: string; inner?: string; height?: number; insets?: (left: number, right: number) => void; children?: any }) {
  const row = <View class={'flex-1 flex-row items-center self-stretch ' + (props.inner ?? '')}
    onLayout={props.insets ? event => props.insets!(event.bounds.origin.x, Math.max(0, windowSize().width - event.bounds.origin.x - event.bounds.size.width)) : undefined}>
    {props.children}
  </View>
  return desktop
    ? <TitleBar class={props.outer} style={{ height: props.height ?? topBarHeight }}>{row}</TitleBar>
    : <View class={'flex-row ' + (props.outer ?? '')} style={{ height: props.height ?? topBarHeight }}>{row}</View>
}
