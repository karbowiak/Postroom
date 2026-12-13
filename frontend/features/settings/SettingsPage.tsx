import { Scroll, View } from 'nsh'
import { Text } from '../../ui/text'
import { useScrollMemory } from '../../state/scroll'
import { settingsGroups, settingsSections, toneToken } from '../../data/settings'
import type { SettingsSection } from '../../data/settings'
import { useWorkspace } from '../../state/workspace'
import { Select } from '../../ui/controls'
import { Icon } from '../../ui/primitives'
import { isDesktop, isPhone, layout, tokenColor, elevation, focusRing } from '../../ui/theme'
import { si } from './icons'
import { IconTile } from './kit'
import { AboutSection } from './sections/AboutSection'
import { AccountsSection } from './sections/AccountsSection'
import { AISection } from './sections/AISection'
import { AppearanceSection } from './sections/AppearanceSection'
import { AuditSection } from './sections/AuditSection'
import { CalendarSection } from './sections/CalendarSection'
import { MailSection } from './sections/MailSection'
import { McpSection } from './sections/McpSection'
import { NotificationsSection } from './sections/NotificationsSection'
import { ProfileSection } from './sections/ProfileSection'
import { SecuritySection } from './sections/SecuritySection'
import { SystemSection } from './sections/SystemSection'
import { TagsSection } from './sections/TagsSection'
import { UsersSection } from './sections/UsersSection'
import { lookClass } from '../../ui/look'

const bodies: Record<SettingsSection['value'], () => any> = {
  profile: ProfileSection, appearance: AppearanceSection, notifications: NotificationsSection, security: SecuritySection,
  accounts: AccountsSection, mail: MailSection, calendar: CalendarSection, tags: TagsSection,
  ai: AISection, mcp: McpSection,
  users: UsersSection, audit: AuditSection, system: SystemSection, about: AboutSection,
}

const about = settingsSections.find(section => section.value === 'about')!

/** One menu entry, the reference's `.side-nav-item` with its tone-colored icon. */
function NavItem(props: { section: SettingsSection; selected: boolean; press: () => void; list?: boolean }) {
  return <View role="button" focusable testID={'settings-nav-' + props.section.value} accessibilityLabel={props.section.label}
    accessibilityState={{ selected: props.selected }} onPress={props.press}
    class={lookClass(focusRing + ' ' + (props.list
      ? 'flex-row items-center gap-3 min-h-[52px] px-3.5 bg-card hover:bg-hover'
      : 'flex-row items-center gap-2 min-h-[34px] px-2.5 py-1.5 rounded-control border hover:bg-hover '
        + (props.selected ? 'bg-selected border-selected-ring' : 'border-transparent')))}>
    <Icon src={si[props.section.icon]} size={16} color={tokenColor(toneToken[props.section.tone])} />
    <Text class={(props.list ? 'flex-1 text-lead ' : 'flex-1 text-small ')
      + (props.selected && !props.list ? 'font-semibold text-foreground-strong' : 'text-foreground') + ' truncate'}>{props.section.label}</Text>
    {props.list ? <Icon src={si['chevron-right']} size={16} /> : null}
  </View>
}

/** The settings menu: a side column on a desktop, the whole page at /settings on a phone. */
function SettingsNav(props: { list?: boolean }) {
  const { settings, status, scroll } = useWorkspace()
  const navMemory = useScrollMemory(scroll, () => 'settings-nav')
  const email = () => status.data()?.account?.email || settings.session.data()?.user?.email || ''
  const groups = () => settingsGroups
    .map(group => ({ ...group, sections: settings.sections().filter(section => section.group === group.value) }))
    .filter(group => group.sections.length)
  const item = (section: SettingsSection) => <NavItem section={section} list={props.list}
    selected={settings.active().value === section.value} press={() => settings.open(section.value)} />
  const listGroup = (label: string | undefined, sections: readonly SettingsSection[]) => <View class="gap-1.5">
    {label ? <Text class="px-1 text-label font-semibold uppercase tracking-[0.06em] text-muted-foreground">{label}</Text> : null}
    <View class={lookClass("rounded-card overflow-hidden")}>
      {sections.map((section, i) => <View class={i ? 'border-t border-border' : ''}>{item(section)}</View>)}
    </View>
  </View>

  if (props.list) {
    return <Scroll testID="settings-nav" class="flex-1" {...navMemory}>
      <View class="gap-[18px] px-4 py-3">
        <View class="gap-0.5 px-1 pt-1">
          <Text class="text-page font-bold text-foreground-strong">Settings</Text>
          <Text class="text-meta text-muted-foreground truncate">{email()}</Text>
        </View>
        {groups().map(group => listGroup(group.label, group.sections))}
        {listGroup(undefined, [about])}
      </View>
    </Scroll>
  }
  return <View testID="settings-nav" accessibilityLabel="Settings sections" class="shrink-0" style={{ width: layout.sidebarWidth }}>
    <Scroll class="flex-1" contentClass="grow pt-[18px] pb-3 pl-3 pr-2.5">
      <View class="gap-0.5 px-2.5 pt-1.5 pb-3.5">
        <Text class="text-small font-semibold text-foreground-strong">Settings</Text>
        <Text class="text-meta text-muted-foreground truncate">{email()}</Text>
      </View>
      {groups().map(group => <View class="gap-0.5 mt-2.5">
        <Text class="px-2.5 py-1.5 mt-3.5 text-label font-semibold uppercase tracking-[0.06em] text-muted-foreground">{group.label}</Text>
        {group.sections.map(item)}
      </View>)}
      {/* About sits at the very bottom of the menu. */}
      <View class="mt-auto pt-5">{item(about)}</View>
    </Scroll>
  </View>
}

/** The open section: a header with its icon, title and description, then its body. */
function SectionPane() {
  const { settings, scroll } = useWorkspace()
  const active = () => settings.active()
  // Each section comes back where it was.
  const sectionMemory = useScrollMemory(scroll, () => 'settings:' + active().value)
  const tone = () => toneToken[active().tone]
  return <View testID="settings-pane" accessibilityLabel={active().label}
    class={lookClass('flex-1 min-w-0 overflow-hidden ' + (isPhone() ? '' : 'bg-card rounded-card border border-border ' + elevation.surface()))}>
    {isPhone()
      ? <View class="gap-1.5 px-4 pt-2.5 pb-3 border-b border-border">
        <View role="link" focusable testID="settings-back" accessibilityLabel="Back to Settings" onPress={() => settings.open('')}
          class={focusRing + ' flex-row items-center gap-0.5 self-start'}>
          <Icon src={si['chevron-left']} size={18} color={tokenColor('primary')} />
          <Text class="text-body font-medium text-primary">Settings</Text>
        </View>
        <Text testID="settings-title" class="text-page font-bold text-foreground-strong">{active().label}</Text>
        <Text class="text-small text-muted-foreground leading-[1.5]">{active().description}</Text>
      </View>
      : <View class="flex-row items-center gap-3.5 px-4 py-4 border-b border-border">
        <IconTile icon={si[active().icon]} tone={tone()} />
        <View class="flex-1 min-w-0">
          <Text testID="settings-title" class="text-title font-semibold tracking-[-0.015em] text-foreground-strong">{active().label}</Text>
          <Text class="mt-0.5 text-small text-muted-foreground">{active().description}</Text>
        </View>
        {isDesktop() ? null : <Select testID="settings-section-select" label="Settings section" class="w-[200px]"
          value={active().value} change={value => settings.open(value as SettingsSection['value'])}
          items={settings.sections().map(section => ({ value: section.value, label: section.label }))} />}
      </View>}
    <Scroll testID="settings-scroll" class="flex-1" {...sectionMemory}>
      <View class={'gap-4 max-w-[820px] ' + (isPhone() ? 'px-2.5 pt-3 pb-7' : 'px-6 pt-[22px] pb-10')}>
        {/* Keyed by section: each body mounts fresh, as the reference's :key does. */}
        {(() => {
          const Body = bodies[active().value]
          return <Body />
        })()}
      </View>
    </Scroll>
  </View>
}

/**
 * Settings: the menu beside the open section from 1180pt; the section alone (with a section
 * picker in its header) from 700pt; on a phone, the menu at /settings and each section as its own
 * page with a way back.
 */
export function SettingsPage() {
  const { settings } = useWorkspace()
  const atMenu = () => settings.segment() === ''
  return <View testID="settings-page" class="flex-1 flex-row min-w-0">
    {isPhone()
      ? atMenu() ? <SettingsNav list /> : <SectionPane />
      : <>
        {isDesktop() ? <SettingsNav /> : null}
        <SectionPane />
      </>}
  </View>
}
