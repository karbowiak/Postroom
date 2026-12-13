// The people list, the reference's `.ppl-list`: title, count, New, the book choice below the desktop
// width, the filter, then people under sticky letters with an A–Z rail beside them.
import { useListMemory } from '../../state/scroll'
import { effect, List, untracked, View } from 'nsh'
import { Text } from '../../ui/text'
import type { ListRef } from 'nsh'
import { contactSubtitle, displayName } from '../../data/contacts'
import type { ContactEntry } from '../../data/contacts'
import { useWorkspace } from '../../state/workspace'
import { Alert, Button, Menu, Select, TextField } from '../../ui/controls'
import { EmptyState, Skeleton } from '../../ui/layout'
import { Icon, Pane } from '../../ui/primitives'
import { isDesktop, isPhone, focusRing } from '../../ui/theme'
import { ci } from './icons'
import { rowActions } from '../../ui/actions'
import { useComposer } from '../../state/composer'
import { useFindMail } from './ContactDetail'
import { ContactAvatar } from './look'
import { formatCount, plural } from '../../data/format'
import { compact, lookClass } from '../../ui/look'

type Item = { kind: 'letter'; letter: string } | { kind: 'contact'; contact: ContactEntry }

const ALL = '__all__'

/** One person. Rows are recycled, so the row reads its contact through an accessor. */
function PersonRow(props: { contact: () => ContactEntry }) {
  const { contacts, toasts } = useWorkspace()
  const contact = () => props.contact()
  const active = () => contacts.activeId() === contact().id
  const name = () => displayName(contact())
  const composer = useComposer()
  const email = () => contact().emails[0]
  const findMail = useFindMail()
  const targets = () => (contacts.books.data() ?? []).filter(book => book.writable && book.id !== contact().addressBookId)
  const { Wrap, openSheet } = rowActions(() => ({
    title: name(),
    subtitle: contactSubtitle(contact()) || undefined,
    testID: 'contact-actions-' + contact().id,
    groups: [
      [
        { id: 'open', label: 'Open', icon: ci.userRound, tone: 'primary' },
        !!email() && { id: 'email', label: 'Send email', icon: ci.send, tone: 'primary' },
        !!email() && { id: 'copy', label: 'Copy email address', icon: ci.copy },
      ],
      [
        { id: 'edit', label: 'Edit…', icon: ci.pencil },
        // Other writable address books, the reference's Move to.
        targets().length > 0 && { id: 'move', label: 'Move to', icon: ci.bookUser, items: [{ actions: targets().map(book => ({ id: 'move:' + book.id, label: book.name, icon: ci.bookUser })) }] },
        !!email() && { id: 'find-mail', label: 'Find mail', icon: ci.search },
      ],
      [{ id: 'delete', label: 'Delete contact', icon: ci.trash, destructive: true,
        confirm: { title: `Delete ${name()}?`, description: `The contact is removed from ${contact().addressBook}.`, label: 'Delete' } }],
    ],
    select: id => {
      const c = contact()
      if (id === 'open') contacts.open(c.id)
      else if (id === 'email') composer.open('new', undefined, { to: [`${name()} <${email()}>`] })
      else if (id === 'copy') void toasts.copyText(email()!, { title: 'Email address copied', tone: 'neutral' })
      else if (id === 'edit') contacts.editor.set({ id: c.id })
      else if (id.startsWith('move:')) {
        const book = targets().find(item => item.id === Number(id.slice(5)))
        if (book) void contacts.save({ addressBookId: book.id }, c.id)
      }
      else if (id === 'find-mail') findMail(email()!)
      else void contacts.remove(c.id)
    },
  }))
  return <Wrap><View role="button" focusable testID={'contact-' + contact().id} accessibilityLabel={name()} accessibilityState={{ selected: active() }}
    onPress={() => contacts.open(contact().id)} onLongPress={isPhone() ? openSheet : undefined}
    class={lookClass(focusRing + ' ' + ('flex-row items-center gap-3 mx-1.5 px-2.5 rounded-row border hover:bg-hover '
      + (isPhone() ? (compact() ? 'min-h-12 py-1 ' : 'min-h-16 py-2 ') : compact() ? 'py-1 ' : 'py-2 ') + (active() ? 'bg-selected border-selected-ring' : 'border-transparent')))}>
    <ContactAvatar name={name()} photo={contact()} />
    <View class="flex-1 min-w-0 gap-0.5">
      <Text class="text-small font-semibold text-foreground-strong truncate">{name()}</Text>
      <Text class="text-label text-muted-foreground truncate">{contactSubtitle(contact())}</Text>
    </View>
    <View class="flex-row gap-1.5 opacity-55">
      {contact().emails.length ? <Icon src={ci.mail} size={13} /> : null}
      {contact().phones.length ? <Icon src={ci.phone} size={13} /> : null}
    </View>
  </View></Wrap>
}

/** The address books as choices, the reference's `bookChoices`. */
function useBookChoices() {
  const { contacts } = useWorkspace()
  return () => [
    { value: ALL, label: 'All contacts', count: contacts.all().length },
    ...contacts.bookList().map(item => ({ value: String(item.id), label: item.name, count: item.count })),
  ]
}

export function ContactList(props: { width?: number }) {
  const { contacts, scroll } = useWorkspace()
  const choices = useBookChoices()
  let list: ListRef | undefined
  // The list comes back where it was for each address book and filter.
  const memory = useListMemory(scroll, () => `contacts:${contacts.book() ?? 'all'}:${contacts.filter()}`, () => items().length > 0)
  /** The people on screen, so opening one already in view does not scroll. */
  let visibleIds = new Set<number>()
  const title = () => contacts.bookList().find(item => item.id === contacts.book())?.name ?? 'All contacts'
  const choice = () => contacts.book() === null ? ALL : String(contacts.book())
  const choose = (value: string) => contacts.book.set(value === ALL ? null : Number(value))
  const items = (): Item[] => contacts.groups().flatMap(([letter, people]) =>
    [{ kind: 'letter' as const, letter }, ...people.map(contact => ({ kind: 'contact' as const, contact }))])
  const sticky = () => items().flatMap((item, index) => item.kind === 'letter' ? [index] : [])
  const letters = () => contacts.groups().map(([letter]) => letter)
  // The opened person scrolls into view (a deep link, a search result), as the reference does.
  effect(() => {
    const id = contacts.activeId()
    if (id == null) return
    const index = untracked(items).findIndex(item => item.kind === 'contact' && item.contact.id === id)
    if (index >= 0 && !untracked(() => visibleIds.has(id))) list?.scrollToIndex({ index, animated: true, viewPosition: 0.3 })
  })
  const jump = (letter: string) => {
    const index = items().findIndex(item => item.kind === 'letter' && item.letter === letter)
    if (index >= 0) list?.scrollToIndex({ index, animated: true })
  }
  const summary = () => contacts.directory.loading() ? 'Loading…'
    : plural(contacts.filtered().length, 'person', 'people')
  const filter = () => contacts.filter()

  return <Pane testID="contacts-list-pane" class={isPhone() ? 'flex-1 min-w-0' : 'shrink-0'}>
    <View style={{ width: isPhone() ? undefined : props.width }} class="flex-1 min-w-0">
      <View class={'gap-2.5 border-b border-border ' + (isPhone() ? 'px-3 pt-3.5 pb-3' : 'px-4 pt-3.5 pb-3')}>
        <View class="flex-row items-center gap-2">
          {isPhone()
            ? <Menu label="Address book" testID="book-menu" select={choose}
              items={choices().map(item => ({ id: item.value, label: `${item.label}  ${formatCount(item.count)}`, checked: item.value === choice() }))}>
              <View class="flex-row items-center gap-1.5 h-9">
                <Text class="text-title font-bold text-foreground-strong">{title()}</Text>
                <Icon src={ci.chevronDown} size={16} />
              </View>
            </Menu>
            : <Text class="flex-1 text-title font-semibold text-foreground-strong truncate tracking-[-0.015em]">{title()}</Text>}
          {isPhone() ? <View class="flex-1" /> : null}
          <Button testID="new-contact" icon={ci.userPlus} label={isPhone() ? undefined : 'New contact'} accessibilityLabel="New contact" size="sm"
            press={() => contacts.editor.set({ id: null })} />
        </View>
        {isPhone() ? null : <Text testID="contacts-count" class="-mt-2 text-meta text-muted-foreground">{summary()}</Text>}
        {isDesktop() || isPhone() ? null : <Select label="Address book" testID="book-select" value={choice()} change={choose}
          items={choices().map(item => ({ value: item.value, label: item.label }))} />}
        <TextField testID="contacts-filter" icon={ci.search} placeholder="Filter by name, company, email or phone" accessibilityLabel="Filter contacts"
          value={filter()} change={value => contacts.filter.set(value)} class="bg-background-muted"
          trailing={filter() ? <Button icon={ci.x} variant="link" tone="neutral" size="xs" accessibilityLabel="Clear filter" press={() => contacts.filter.set('')} /> : null} />
        {contacts.directory.error() ? <Alert tone="error" title="Could not load contacts." /> : null}
      </View>
      <View class="flex-1 flex-row min-h-0">
        {contacts.directory.loading() ? <View class="flex-1"><Skeleton rows={8} /></View>
          : !contacts.filtered().length
            ? <EmptyState testID="contacts-empty" icon={filter() ? ci.searchX : ci.contactRound}
              title={filter() ? `No one matches “${filter()}”` : 'No contacts yet'}
              description={filter() ? 'Try a shorter name or another detail.' : 'Contacts appear here once your connected address book has synchronized.'} />
            : <List testID="contacts-list" ref={ref => { list = ref; memory.ref(ref) }} each={items()} onScroll={memory.onScroll}
              onViewableItemsChange={info => { visibleIds = new Set(info.viewableItems.flatMap(token => token.item.kind === 'contact' ? [token.item.contact.id] : [])) }} stickyHeaderIndices={sticky()} estimatedItemSize={54}
              keyExtractor={item => item.kind === 'letter' ? 'letter-' + item.letter : 'contact-' + item.contact.id}
              class="flex-1" contentClass="pb-4">
              {item => <>{item().kind === 'letter'
                ? <View testID={'letter-' + (item() as { letter: string }).letter} class="bg-card px-4 pt-2.5 pb-1.5">
                  <Text class="text-label font-bold text-primary tracking-[0.08em]">{(item() as { letter: string }).letter}</Text>
                </View>
                : <View><PersonRow contact={() => (item() as { contact: ContactEntry }).contact} /></View>}</>}
            </List>}
        {letters().length > 4 && contacts.filtered().length ? <View testID="letter-rail" accessibilityLabel="Jump to letter"
          class="justify-center gap-px py-1.5 px-1">
          {letters().map(letter => <View role="button" focusable accessibilityLabel={'Jump to ' + letter} onPress={() => jump(letter)}
            class={focusRing + ' ' + ('items-center rounded-[4px] py-px hover:bg-active ' + (isPhone() ? 'w-8' : 'w-5'))}>
            <Text class={(isPhone() ? 'text-meta' : 'text-tiny') + ' font-bold text-muted-foreground hover:text-primary'}>{letter}</Text>
          </View>)}
        </View> : null}
      </View>
    </View>
  </Pane>
}
