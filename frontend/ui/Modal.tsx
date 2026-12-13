// Modal and ConfirmModal built on nsh/base Dialog with focus restoration and open-modal tracking.
import { cleanup, computed, effect, Scroll, untracked, View } from 'nsh'
import { Text } from './text'
import { Dialog } from 'nsh/base'
import { Alert, Button } from './controls'
import { openModals, recentTrigger, restoreFocus } from './focus'
import { icon } from './icons'
import { elevation, isPhone, scrim } from './theme'
import { lookClass } from './look'

/** The reference's PostroomModal: a centered card with a title, optional description and close button. */
export function Modal(props: {
  open: boolean; title?: string; description?: string; width?: number; children?: any; footer?: any; testID?: string
  /** It closes: `back` for Escape or the platform's back, `dismiss` for the ✕, the backdrop or the app. */
  close: (how?: 'back' | 'dismiss') => void
  /** A writing dialog (compose, an event, a contact): on a phone it fills the screen, as a native editor. */
  full?: boolean
  /** Whether Escape, backdrop presses, or swiping down close the dialog (default true). */
  dismissable?: boolean
  /** Assistive role (default `'dialog'`). */
  role?: 'dialog' | 'alertdialog'
}) {
  const filling = computed(() => !!props.full && isPhone())
  const dismissable = () => props.dismissable !== false
  effect(() => {
    if (!props.open) return
    // What opened it gets the keyboard focus back when it closes, so Tab goes on from there.
    const opener = recentTrigger()
    untracked(() => openModals.set(openModals() + 1))
    cleanup(() => {
      openModals.set(openModals() - 1)
      restoreFocus(opener)
    })
  })
  return <Dialog open={props.open} testID={props.testID} accessibilityLabel={props.title}
    accessibilityDescription={props.description} role={props.role}
    closeOnEscape={dismissable()} closeOnBackdropPress={dismissable()} closeOnSwipe={dismissable()}
    onOpenChange={event => { if (!event.open) props.close(event.reason === 'cancel' ? 'back' : 'dismiss') }}
    backdropClass={scrim.dialog} backdropStyle={scrim.style}
    class={lookClass(filling()
      ? 'flex-1 self-stretch bg-card overflow-hidden pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]'
      : 'self-center my-auto max-w-[94%] bg-card rounded-dialog border border-border overflow-hidden ' + elevation.floating())}
    style={{ width: filling() ? undefined : props.width ?? 520 }}>
    <View class={'flex-row items-start gap-3 pb-3 ' + (filling() ? 'px-4 pt-3 border-b border-border' : 'px-5 pt-5')}>
      <View class="flex-1 gap-1">
        {props.title ? <Text class="text-title font-semibold text-foreground-strong">{props.title}</Text> : null}
        {props.description ? <Text class="text-small text-muted-foreground">{props.description}</Text> : null}
      </View>
      <Button icon={icon.close} variant="ghost" tone="neutral" size="sm" accessibilityLabel="Close" disabled={!dismissable()} press={() => props.close('dismiss')} />
    </View>
    {filling()
      ? <Scroll class="flex-1"><View class="px-4 py-4 gap-4">{props.children}</View></Scroll>
      : <View class="px-5 pb-5 gap-4">{props.children}</View>}
    {props.footer ? <View class="flex-row justify-end gap-2 px-5 py-3 border-t border-border bg-background-muted">{props.footer}</View> : null}
  </Dialog>
}

/**
 * Asks before a destructive action: a small modal with Cancel and a red confirm button. While
 * `busy`, the buttons wait and the modal stays open; `error` shows above the buttons.
 */
export function ConfirmModal(props: {
  open: boolean; close: () => void; confirm: () => void; label: string
  title?: string; description?: string; busy?: boolean; error?: string; testID?: string; confirmTestID?: string; width?: number
}) {
  const close = () => { if (!props.busy) props.close() }
  return <Modal open={props.open} close={close} title={props.title} description={props.description} width={props.width ?? 420} testID={props.testID}
    dismissable={!props.busy} role="alertdialog"
    footer={<>
      <Button label="Cancel" variant="ghost" tone="neutral" disabled={props.busy} press={close} />
      <Button testID={props.confirmTestID} label={props.label} tone="error" loading={props.busy} press={props.confirm} />
    </>}>
    {props.error ? <Alert tone="error" title={props.error} /> : null}
  </Modal>
}
