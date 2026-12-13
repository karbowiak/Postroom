import { effect, keymap, View } from 'nsh'
import { Text } from '../ui/text'
import type { ImageAsset } from 'nsh/types'
import alertIcon from '../assets/icons/circle-alert.svg'
import checkIcon from '../assets/icons/circle-check.svg'
import infoIcon from '../assets/icons/info.svg'
import warningIcon from '../assets/icons/triangle-alert.svg'
import closeIcon from '../assets/icons/x.svg'
import { elevation, isPhone, tokenColor, focusRing } from '../ui/theme'
import { useWorkspace } from '../state/workspace'
import { Button } from '../ui/controls'
import type { Tone } from '../ui/controls'
import { Icon } from '../ui/primitives'
import { lookClass } from '../ui/look'

/** Each tone's icon and its color on the dark toast; the neutral tone keeps a light dot. */
const toneIcons: Record<Exclude<Tone, 'neutral'>, { src: ImageAsset; token: string; label: string }> = {
  primary: { src: infoIcon, token: 'toast-accent', label: 'Info' },
  info: { src: infoIcon, token: 'toast-info', label: 'Info' },
  success: { src: checkIcon, token: 'toast-success', label: 'Done' },
  warning: { src: warningIcon, token: 'toast-warning', label: 'Warning' },
  error: { src: alertIcon, token: 'toast-error', label: 'Error' },
}

/**
 * The toast stack at the bottom center, clear of the status bar, as in the reference. On a phone a
 * toast is a thin bar along the bottom edge, clear of the home indicator (postroom.css). The toasts
 * wait while the pointer is over them or the keyboard focus is in them, and ⌘Z / Ctrl+Z runs the
 * newest one's Undo (outside text fields, which keep their own undo).
 */
export function Toasts() {
  const { toasts } = useWorkspace()
  effect(() => {
    const undoable = toasts.latestAction()
    if (!undoable || undoable.action!.label !== 'Undo') return
    return keymap.bind('mod+z', () => { toasts.runLatestAction() }, { when: 'notEditing' })
  })
  // The stack spans the window's width; only the toasts themselves take presses ('box-none'),
  // so the band around them does not block what lies beneath.
  return <View class={isPhone() ? 'absolute bottom-0 left-0 right-0 gap-px' : 'absolute bottom-12 left-0 right-0 items-center gap-2'} style={{ pointerEvents: 'box-none' }}>
    {toasts.items().map(toast => {
      const tone = toast.tone ?? 'primary'
      return <View testID="toast" role="alert"
        onMouseEnter={() => toasts.hold('pointer')} onMouseLeave={() => toasts.release('pointer')}
        onFocusIn={() => toasts.hold('focus')} onFocusOut={() => toasts.release('focus')}
        class={lookClass('flex-row items-center bg-toast-background ' + (isPhone()
          ? 'gap-2 self-stretch pl-4 pr-1.5 py-2'
          : 'gap-3 min-w-[280px] max-w-[460px] rounded-card pl-4 pr-2 py-3 ' + elevation.floating()))}>
        {tone === 'neutral'
          ? <View testID="toast-dot" class="w-2 h-2 rounded-full bg-white/70" />
          : <View testID={'toast-icon-' + tone} accessibilityLabel={toneIcons[tone].label}><Icon src={toneIcons[tone].src} size={16} color={tokenColor(toneIcons[tone].token)} /></View>}
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class="text-body font-medium text-white">{toast.title}</Text>
          {toast.description && !isPhone() ? <Text class="text-small text-white/70">{toast.description}</Text> : null}
        </View>
        {toast.action ? <Button testID="toast-action" label={toast.action.label} variant="soft" tone="neutral" size="sm" press={() => { toast.action!.run(); toasts.dismiss(toast.id) }} /> : null}
        <View role="button" focusable testID="toast-close" accessibilityLabel="Dismiss notification" onPress={() => toasts.dismiss(toast.id)}
          class={lookClass(focusRing + ' w-7 h-7 items-center justify-center rounded-control hover:bg-white/10')}>
          <Icon src={closeIcon} size={14} color="rgba(255,255,255,0.7)" />
        </View>
      </View>
    })}
  </View>
}
