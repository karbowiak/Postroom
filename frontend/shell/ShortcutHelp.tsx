// The keyboard shortcut sheet, the reference's ShortcutHelp: every shortcut in the table, by group.
// Alternative keys for one action (J and ⇧↓) share a row; a sequence reads "G then I". Keys are
// written as the platform writes them (data/keys.ts): ⌥← and ⇧⌘K on a Mac, Alt+← and Ctrl+Shift+K elsewhere.
import { View } from 'nsh'
import { Text } from '../ui/text'
import { shortcutSteps } from '../data/keys'
import { shortcutGroups, shortcutKeys, shortcuts } from '../state/shortcuts'
import { Modal } from '../ui/Modal'
import { Kbd } from '../ui/primitives'
import { isPhone } from '../ui/theme'

type Row = { label: string; combos: string[][] }

/** The sheet's groups and rows: the shortcuts that have keys where the app runs, one key cap per keystroke. */
function helpRows() {
  return shortcutGroups.map(group => {
    const rows: Row[] = []
    for (const item of shortcuts) {
      const keys = item.group === group ? shortcutKeys(item.id) : []
      if (!keys.length) continue
      const combos = keys.map(combo => shortcutSteps(combo).flatMap((step, i) => [...(i ? ['then'] : []), step]))
      const row = rows.find(entry => entry.label === item.label)
      if (row) row.combos.push(...combos)
      else rows.push({ label: item.label, combos })
    }
    return { group, rows }
  }).filter(group => group.rows.length)
}

export function ShortcutHelp(props: { open: boolean; close: () => void }) {
  const groups = helpRows()
  const column = (list: typeof groups) => <View class="flex-1 min-w-0 gap-5">
    {list.map(group => <View testID={'shortcut-group-' + group.group.toLowerCase()} class="gap-1">
      <Text class="pb-2 mb-1 border-b border-border text-label font-semibold uppercase tracking-[0.05em] text-muted-foreground">{group.group}</Text>
      {group.rows.map(row => <View class="flex-row items-center justify-between gap-3 py-1">
        <Text class="flex-1 min-w-0 text-small text-foreground">{row.label}</Text>
        <View class="flex-row items-center gap-1 shrink-0">
          {row.combos.map((combo, i) => <>
            {i ? <Text class="mx-0.5 text-label text-muted-foreground">or</Text> : null}
            {combo.map(key => key === 'then' ? <Text class="text-label text-muted-foreground">then</Text> : <Kbd keys={key} />)}
          </>)}
        </View>
      </View>)}
    </View>)}
  </View>
  // Two columns as in the reference's grid (groups fill across, then down), one on a phone.
  return <Modal open={props.open} close={props.close} testID="shortcut-help" width={640} title="Keyboard shortcuts"
    description="Shortcuts work while no dialog is open. Single-key shortcuts wait while you type in a field.">
    {isPhone()
      ? column(groups)
      : <View class="flex-row gap-7">{column(groups.filter((_, i) => i % 2 === 0))}{column(groups.filter((_, i) => i % 2 === 1))}</View>}
  </Modal>
}
