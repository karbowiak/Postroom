// Test entry: the shared controls and layout pieces the app uses, for visual checks of the UI kit.
import { mount, signal, Text, View } from 'nsh'
import plus from '../assets/icons/plus.svg'
import pencil from '../assets/icons/pencil.svg'
import alert from '../assets/icons/circle-alert.svg'
import { Alert, Badge, Button, Checkbox, Field, Switch, TextField } from '../ui/controls'
import { Modal } from '../ui/Modal'
import { EmptyState, SideNav, SideNavItem, SideNavSection, StatTile } from '../ui/layout'
import { Card, CardTitle } from '../ui/dashboard'
import { SettingsGroup, SettingsRow } from '../features/settings/kit'
import { Avatar, Kbd, SegmentedControl } from '../ui/primitives'
import { keyLabel } from '../data/keys'
import { icon } from '../ui/icons'
import '../ui/fonts'

function Gallery() {
  const on = signal(true)
  const checked = signal(false)
  const text = signal('')
  const open = signal(false)
  const tab = signal('month')
  return <View class="flex-1 flex-row bg-background text-foreground font-sans p-3 gap-3">
    <SideNav title="Calendars" subtitle="December 2026">
      <SideNavSection label="Home cloud"><SideNavItem label="Personal" swatch="#0ea5e9" count={5} selected press={() => {}} /></SideNavSection>
      <SideNavSection label="Mail"><SideNavItem label="Inbox" icon={icon.mail} tone="c-green" count={4} press={() => {}} /></SideNavSection>
    </SideNav>
    <View class="flex-1 gap-3">
      <View class="flex-row gap-3">
        <StatTile label="Mail index" value="8" detail="of 14 messages on the server" icon={icon.mail} progress={0.57} />
        <StatTile label="Needs review" value="1" detail="AI tag suggestions" icon={icon.sparkles} tone="c-yellow" />
      </View>
      <View class="flex-row flex-wrap gap-2 items-center">
        <Button label="New event" icon={plus} />
        <Button label="Edit" icon={pencil} variant="soft" />
        <Button label="Today" variant="soft" size="sm" />
        <Button label="Cancel" variant="outline" tone="neutral" />
        <Button label="Delete" tone="error" variant="soft" />
        <Button icon={pencil} variant="ghost" tone="neutral" accessibilityLabel="Edit" />
        <Button label="Open" disabled />
        <Badge label="Success" tone="success" /><Badge label="Failed" tone="error" /><Badge label="Partial" tone="warning" />
        <Badge label="Running" tone="info" /><Badge label="Default" tone="primary" variant="outline" /><Badge label="Queued" />
        <Kbd keys={keyLabel('mod+k')} /><Avatar name="Ada Lovelace" />
      </View>
      <SegmentedControl label="Range" items={[{ value: 'day', label: 'Day' }, { value: 'week', label: 'Week' }, { value: 'month', label: 'Month' }]} value={tab()} change={tab.set} />
      <Alert title="Local connection" description="Local MCP clients can connect now." tone="warning" icon={alert} />
      <Card>
        <CardTitle icon={icon.mail} title="Connection" trailing={<Text class="text-small text-muted-foreground">Next 14 days</Text>} />
        <Field label="Name" description="Shown to people you write to."><TextField value={text()} change={text.set} placeholder="Ada Lovelace" /></Field>
        <View class="flex-row gap-3 items-center"><Switch checked={on()} change={on.set} label="Enabled" /><Checkbox checked={checked()} change={checked.set} label="Remember" /><Button label="Open modal" press={() => open.set(true)} /></View>
      </Card>
      <SettingsGroup title="Accounts"><SettingsRow title="Desktop notifications" description="Show new mail while the app is open."><Switch checked={on()} change={on.set} label="Notifications" /></SettingsRow></SettingsGroup>
    </View>
    <View class="w-[300px]"><EmptyState title="Nothing scheduled" description="Double-click a day to add an event." icon={icon.mail} /></View>
    <Modal open={open()} close={() => open.set(false)} title="New event" description="Add an event to a calendar." footer={<><Button label="Cancel" variant="outline" tone="neutral" press={() => open.set(false)} /><Button label="Save" /></>}>
      <Field label="Title"><TextField value="" change={() => {}} placeholder="Event title" /></Field>
    </Modal>
  </View>
}
mount(Gallery)
