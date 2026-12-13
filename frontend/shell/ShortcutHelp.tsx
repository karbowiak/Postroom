// The keyboard shortcut sheet, the reference's ShortcutHelp: every shortcut in the table, by group.
// Alternative keys for one action (J and Shift+↓) share a row; a sequence reads "G then I".
import { platform, View } from 'nsh'
import { Text } from '../ui/text'
import { shortcutCaps, shortcutGroups, shortcuts } from '../state/shortcuts'
import { Modal } from '../ui/Modal'
import { Kbd } from '../ui/primitives'
import { isPhone } from '../ui/theme'

type Row = { label: string; combos: string[][] }

function helpRows() {
  const native = platform.os !== 'web'
  return shortcutGroups.map(group => {
    const rows: Row[] = []
    for (const item of shortcuts) {
      if (item.group !== group || ('nativeOnly' in item && item.nativeOnly && !native)) continue
      const combos = item.keys.map(keys => keys.split(' ').flatMap((step, i) => [...(i ? ['then'] : []), ...shortcutCaps(step)]))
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
    description="Shortcuts work anywhere except while typing in a field or with a dialog open.">
    {isPhone()
      ? column(groups)
      : <View class="flex-row gap-7">{column(groups.filter((_, i) => i % 2 === 0))}{column(groups.filter((_, i) => i % 2 === 1))}</View>}
  </Modal>
}
