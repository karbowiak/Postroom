// The desktop side navigation: all contacts, then the address books with their counts.
import { View } from 'nsh'
import { useWorkspace } from '../../state/workspace'
import { SideNav, SideNavItem, SideNavSection } from '../../ui/layout'
import { ci } from './icons'
import { formatCount } from '../../data/format'


export function ContactsSidebar() {
  const { contacts } = useWorkspace()
  return <SideNav testID="contacts-sidebar" title="Contacts" subtitle={`${formatCount(contacts.all().length)} people`}>
    <View class="mb-3.5">
      <SideNavItem testID="book-all" label="All contacts" icon={ci.usersRound} tone="c-green" count={contacts.all().length}
        selected={contacts.book() === null} press={() => contacts.book.set(null)} />
    </View>
    {contacts.bookList().length ? <SideNavSection label="Address books">
      {contacts.bookList().map(item => <SideNavItem testID={'book-' + item.id} label={item.name} icon={ci.bookUser} tone="c-cyan" count={item.count}
        selected={contacts.book() === item.id} press={() => contacts.book.set(contacts.book() === item.id ? null : item.id)} />)}
    </SideNavSection> : null}
  </SideNav>
}
