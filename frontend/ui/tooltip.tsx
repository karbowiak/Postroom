// Tooltips. nsh shows a view's `tooltip` element as it is, with no bubble of its own, so a bare
// string draws nothing visible: `tip` puts the text in the app's bubble.
import { View } from 'nsh'
import { Tooltip } from 'nsh/base'
import type { Placement } from 'nsh/types'
import { shortcutText } from '../data/keys'
import { lookClass } from './look'
import { Text } from './text'
import { elevation } from './theme'

/**
 * A view's hint on the desktops: its text in a small bubble by the view while the pointer rests on
 * it, above it unless `placement` says otherwise (a rail of icons names them on its open side).
 * `keys`, a shortcut as nsh/keymap writes it, follows the text as the platform writes it (⇧⌘J, Ctrl+Shift+J).
 */
export function tip(text: string | null | undefined, placement?: Placement, keys?: string) {
  if (!text) return undefined
  return <Tooltip placement={placement} class={lookClass('max-w-[320px] rounded-[6px] border border-border bg-card px-2 py-1 ' + elevation.floating())}>
    <View class="flex-row items-center gap-2">
      <Text class="shrink text-meta font-medium text-foreground-strong">{text}</Text>
      {keys ? <Text class="text-meta text-muted-foreground">{shortcutText(keys)}</Text> : null}
    </View>
  </Tooltip>
}
