import { View, windowSize } from 'nsh'
import { useWorkspace } from '../../state/workspace'
import { isDesktop, isPhone } from '../../ui/theme'
import { ContactDialog } from './ContactDialog'
import { ContactPane } from './ContactDetail'
import { ContactList } from './ContactList'
import { ContactsSidebar } from './ContactsSidebar'

/**
 * The Contacts view, ported from the Nuxt reference (ContactsView.vue). From 1180pt: address books,
 * people and the contact side by side. From 700pt: people and the contact. On a phone, the people,
 * or the contact once one is open.
 */
export function ContactsPage() {
  const { contacts } = useWorkspace()
  const open = () => contacts.activeId() !== null
  // The reference's grid: clamp(320px, 26vw, 400px) on the desktop, minmax(260px, 38%) below it.
  const listWidth = () => {
    const width = windowSize().width
    return isDesktop() ? Math.min(400, Math.max(320, width * 0.26)) : Math.max(260, (width - 24) * 0.38)
  }
  return <View testID="contacts-page" class={'flex-1 flex-row min-w-0 ' + (isPhone() ? 'gap-2' : 'gap-3')}>
    {isDesktop() ? <ContactsSidebar /> : null}
    {!isPhone() || !open() ? <ContactList width={listWidth()} /> : null}
    {!isPhone() || open() ? <ContactPane /> : null}
    <ContactDialog />
  </View>
}
