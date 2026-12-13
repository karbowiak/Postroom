import { Window } from 'nsh/desktop'
import type { CoreOptions } from '../state/core'
import { Root } from './Root'
import { topBarHeight } from './titleBar'

/**
 * The app's one desktop window. Off the desktops `<Window>` renders its content as the app's
 * surface, so `Root` stays the same on every host. The application menu is shell/AppMenu.tsx;
 * more windows come later.
 */
export function AppWindow(props: CoreOptions) {
  // The app's top bar is the window's title bar: the system draws only its window controls (macOS's
  // traffic lights, the Windows and Linux buttons), and shell/Shell.tsx's TopBar fills the rest.
  return <Window id="main" title="Postroom" defaultSize={{ width: 1440, height: 900 }} minSize={{ width: 360, height: 520 }}
    titleBar={{ style: 'hidden', height: topBarHeight }} closeOnEscape={false} restoreBounds>
    <Root {...props} />
  </Window>
}
