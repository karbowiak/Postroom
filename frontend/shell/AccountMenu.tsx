// The desktop top bar's account menu: the signed-in user's photo, opening MCP, Activity, Settings,
// the color mode, their own contact card and Sign out. Narrower layouts keep those in the drawer.
import { colorScheme, View } from 'nsh'
import { Menu as BaseMenu, MenuSeparator } from 'nsh/base'
import type { ViewRef } from 'nsh/types'
import { viewLabels } from '../data/types'
import type { WorkspaceView } from '../data/routes'
import { ContactAvatar, tint } from '../features/contacts/look'
import { checkForUpdates, updatable } from '../state/updates'
import { useWorkspace } from '../state/workspace'
import type { Action } from '../ui/actions'
import { PopupItems, popupClass, popupStartingClass } from '../ui/actions'
import { noteTrigger } from '../ui/controls'
import { icon, viewIcon } from '../ui/icons'
import { lookClass } from '../ui/look'
import { Text } from '../ui/text'
import { focusRing } from '../ui/theme'
import contactIcon from '../assets/icons/contact-round.svg'

/**
 * Who is signed in, and their own card in the address book: the first contact with their sign-in
 * address or one of their mailboxes' addresses (for each address, the one with the lowest ID). The
 * card's photo and name stand for them.
 */
export function useMe() {
  const { settings, mail, queries, api } = useWorkspace()
  const user = () => settings.session.data()?.user ?? null
  const addresses = () => [...new Set([user()?.email, ...(mail.accounts.data() ?? []).map(account => account.email)]
    .filter((address): address is string => Boolean(address?.includes('@'))).map(address => address.toLowerCase()))]
  // Once the session and the mailboxes are known, so the addresses are looked up once. Under
  // ['contacts'], so saving a contact (its photo too) loads it again.
  const settled = (query: { data(): unknown; error(): unknown }) => query.data() !== undefined || Boolean(query.error())
  const known = () => settled(settings.session) && settled(mail.accounts)
  const card = queries.query(() => known() && addresses().length ? ['contacts', 'me', ...addresses()] : false, async key => {
    for (const email of key.slice(2) as string[]) {
      const match = (await api.get('/api/contacts/lookup', { query: { email } }).catch(() => null))?.contact
      if (!match) continue
      const detail = await api.get('/api/contacts/{id}', { params: { id: match.id } }).catch(() => null)
      return { id: match.id, name: match.name, email, hasPhoto: detail?.hasPhoto ?? false, photoVersion: detail?.version ?? null }
    }
    return null
  })
  return {
    user,
    card: () => card.data() ?? null,
    name: () => card.data()?.name || user()?.name || user()?.email.split('@')[0] || 'Account',
    email: () => user()?.email ?? card.data()?.email ?? '',
  }
}

// Each page's icon in its own colour.
const tones: Partial<Record<WorkspaceView, string>> = { mcp: 'c-cyan', activity: 'c-green', settings: 'c-blue' }

export function AccountMenu() {
  const { view, go, navigate, signOut, settings } = useWorkspace()
  const me = useMe()
  let ref: ViewRef | undefined
  const dark = () => colorScheme() === 'dark'
  const groups = (): Action[][] => [
    (['mcp', 'activity', 'settings'] as const).map(name => ({ id: name, label: viewLabels[name], icon: viewIcon[name], tone: tones[name], checked: view() === name })),
    [
      { id: 'color-mode', label: dark() ? 'Light mode' : 'Dark mode', icon: dark() ? icon.sun : icon.moon, tone: dark() ? 'c-yellow' : 'c-purple' },
      ...(me.card() ? [{ id: 'card', label: 'My contact card', icon: contactIcon, tone: 'c-pink' }] : []),
      ...(updatable() ? [{ id: 'updates', label: 'Check for updates…', icon: icon.refresh, tone: 'c-green' }] : []),
    ],
    [{ id: 'sign-out', label: 'Sign out', icon: icon.logOut, tone: 'c-red' }],
  ]
  const select = (id: string) => {
    if (id === 'card') navigate({ view: 'contacts', entityId: String(me.card()!.id) })
    else if (id === 'color-mode') settings.appearance.setMode(dark() ? 'light' : 'dark')
    else if (id === 'updates') void checkForUpdates()
    else if (id === 'sign-out') void signOut()
    else go(id as WorkspaceView)
  }
  // Just the photo in the bar; the name and address head the menu.
  const trigger = <View ref={r => { ref = r }} role="button" focusable testID="account-menu" accessibilityLabel={`Account: ${me.name()}`}
    onPress={() => noteTrigger(ref)}
    class={lookClass(focusRing + ' p-0.5 rounded-full border-2 border-transparent hover:border-foreground/25')}>
    <ContactAvatar name={me.name()} photo={me.card()} size={30} />
  </View>
  return <BaseMenu popupClass={lookClass(popupClass + ' min-w-[260px]')} popupStartingClass={popupStartingClass} align="end" trigger={trigger}>
    {/* In the avatar's hue, as the contact's own page is. */}
    <View testID="account-menu-header" class="flex-row items-center gap-3 p-2.5 mb-1 rounded-[8px] border"
      style={{ backgroundColor: tint.wash(me.name()), borderColor: tint.edge(me.name()) }}>
      <ContactAvatar name={me.name()} photo={me.card()} size={40} />
      <View class="flex-1 min-w-0 gap-0.5">
        <Text class="truncate text-small font-semibold text-foreground-strong">{me.name()}</Text>
        {me.email() ? <Text class="truncate text-meta" style={{ color: tint.heading(me.name()) }}>{me.email()}</Text> : null}
      </View>
    </View>
    <MenuSeparator class="h-px mb-1 mx-1 bg-border" />
    <PopupItems groups={groups()} select={select} testID="account-menu" />
  </BaseMenu>
}
