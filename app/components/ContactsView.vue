<script setup lang="ts">
import type { MailtoDraft } from '../../shared/mail-links'
import { useNavMotion } from '~/composables/useNavMotion'
import { createDragType } from '~/utils/drag'
import { useDropTarget } from '~/composables/useDropTarget'
import { useAccountQuery } from '~/composables/useAccountQuery'
import PersonAvatar from './PersonAvatar.vue'
import { formatPhone, mailSearch } from '~/utils/contact-format'
import { useClipboardCopy } from '~/composables/useClipboardCopy'
import { collectionSections, sectionMenuItems } from '~/utils/collections'
import { personHue } from '~/utils/people'
import { parseWorkspacePath } from '~/utils/workspace-routes'
import { type Contact, type ContactCard, contactPhotoUrl } from '~/composables/useContactEditing'

type ContactPage = { contacts: Contact[]; nextOffset: number | null }

const props = defineProps<{ detail?: Contact | null; search?: string }>()
/** A contact's Email opens the composer with the address filled in. */
const emit = defineEmits<{ composeLink: [draft: MailtoDraft] }>()
const composeTo = (to: string) => emit('composeLink', { to, cc: '', bcc: '', subject: '', text: '' })
const panes = useTemplateRef<HTMLElement>('panes')
useViewportSegments(panes)
const route = useRoute()
const router = useRouter()
const copy = useClipboardCopy()
const filter = ref(props.search || '')
/** The address book being browsed, by id: two accounts can each have one called "Contacts". */
const book = ref<number | null>(null)
watch(
  () => props.search,
  value => {
    filter.value = value || ''
  },
)

const contactsQuery = useAccountQuery(
  'contacts-directory',
  async request => {
    const contacts: Contact[] = []
    // The directory is local and small enough to hold in full, so filtering is instant.
    for (let offset = 0, page = 0; page < 50; page++) {
      const response = await request<ContactPage>('/api/contacts', { query: { limit: 500, offset } })
      contacts.push(...response.contacts)
      if (response.nextOffset === null || response.nextOffset === undefined) break
      offset = response.nextOffset
    }
    return contacts
  },
  { staleTime: 30_000 },
)

const all = computed(() => contactsQuery.data.value || [])
const books = computed(() => {
  const counts = new Map<number, number>()
  for (const contact of all.value) {
    counts.set(contact.addressBookId, (counts.get(contact.addressBookId) || 0) + 1)
  }
  return (addressBooks.value || []).map(item => ({ ...item, count: counts.get(item.id) || 0 }))
})
/** Address books in account sections; no headings with a single account. */
const bookSections = computed(() => collectionSections(books.value))
// Select items cannot use an empty value, so "all" gets its own sentinel.
const allBooks = '__all__'
const bookChoices = computed(() => [
  { label: 'All contacts', value: allBooks },
  ...books.value.map(item => ({
    label:
      item.accountLabel && bookSections.value.length > 1 ? `${item.name} · ${item.accountLabel}` : item.name,
    value: String(item.id),
  })),
])
/** The phone title menu: every address book, with the number of people in each. */
const bookMenu = computed(() => [
  bookChoices.value.map(choice => ({
    label: choice.label,
    type: 'checkbox' as const,
    checked: bookChoice.value === choice.value,
    suffix:
      choice.value === allBooks
        ? all.value.length.toLocaleString('en-GB')
        : books.value.find(item => String(item.id) === choice.value)?.count.toLocaleString('en-GB'),
    onSelect: () => (bookChoice.value = choice.value),
  })),
])
const bookChoice = computed({
  get: () => (book.value === null ? allBooks : String(book.value)),
  set: value => {
    book.value = value === allBooks ? null : Number(value)
  },
})

function displayName(contact: Contact) {
  return (
    contact.name.trim() || contact.organization || contact.emails[0] || contact.phones[0] || 'Unnamed contact'
  )
}
function subtitle(contact: Contact) {
  if (contact.name && contact.organization) return contact.organization
  return contact.emails[0] || (contact.phones[0] && formatPhone(contact.phones[0])) || contact.addressBook
}
function letterOf(contact: Contact) {
  const first = displayName(contact).normalize('NFD').replace(/\p{M}/gu, '').charAt(0).toUpperCase()
  return /[A-Z]/.test(first) ? first : '#'
}

const filtered = computed(() => {
  const terms = filter.value.toLowerCase().split(/\s+/).filter(Boolean)
  return all.value
    .filter(contact => book.value === null || contact.addressBookId === book.value)
    .filter(contact => {
      const haystack = [contact.name, contact.organization, ...contact.emails, ...contact.phones]
        .join(' ')
        .toLowerCase()
      return terms.every(term => haystack.includes(term))
    })
    .sort((a, b) => displayName(a).localeCompare(displayName(b), 'da', { sensitivity: 'base' }))
})
const groups = computed(() => {
  const map = new Map<string, Contact[]>()
  for (const contact of filtered.value) {
    const letter = letterOf(contact)
    if (!map.has(letter)) map.set(letter, [])
    map.get(letter)!.push(contact)
  }
  return [...map.entries()].sort(([a], [b]) => (a === '#' ? 1 : b === '#' ? -1 : a.localeCompare(b)))
})
const letters = computed(() => groups.value.map(([letter]) => letter))
const entityId = computed(() => Number(parseWorkspacePath(route.path)?.entityId) || undefined)
const active = computed(() => {
  if (!entityId.value) return null
  return (
    all.value.find(contact => contact.id === entityId.value) ||
    (props.detail?.id === entityId.value ? props.detail : null)
  )
})
const scroller = ref<HTMLElement>()

function jump(letter: string) {
  scroller.value
    ?.querySelector(`[data-letter="${letter}"]`)
    ?.scrollIntoView({ block: 'start', behavior: 'smooth' })
}

function close() {
  void router.push('/contacts')
}

const { addressBooks, remove, move } = useContactEditing()
/** Moves a contact; the open one follows to its new id. */
async function moveTo(contact: Contact, target: { id: number; name: string }) {
  const moved = await move(contact, target)
  if (moved && active.value?.id === contact.id) void router.replace(`/contacts/${moved.id}`)
}
// ── Dragging people onto an address book in the sidebar moves them there ─
const contactDrag = createDragType('application/x-postroom-contact', value =>
  typeof value === 'number' && Number.isInteger(value) ? value : null,
)
const {
  target: dropTarget,
  over: overDrop,
  leave: leaveDrop,
  drop,
} = useDropTarget<number, number>(contactDrag)
const dragContact = (origin: DragEvent, contact: Contact) => contactDrag.start(origin, contact.id)
function dropContact(origin: DragEvent, target: { id: number; name: string }) {
  drop(origin, id => {
    const contact = all.value.find(item => item.id === id)
    if (contact && contact.addressBookId !== target.id) void moveTo(contact, target)
  })
}
const editorOpen = ref(false)
const editing = ref<number | null>(null)
const activeCard = useContactCard(computed(() => active.value?.id))
/** On a phone, a contact pushes in over the list and Back brings the list back. */
const motion = useNavMotion(() => !!active.value)
const confirmingDelete = ref(false)
const deleting = ref(false)
watch(
  () => active.value?.id,
  () => {
    confirmingDelete.value = false
  },
)
/** New contacts land in the address book being browsed, when there is one. */
const browsingBookId = computed(() => book.value ?? undefined)
function edit(contact: Contact | null) {
  editing.value = contact?.id ?? null
  editorOpen.value = true
}
// Phones put New contact in the top bar.
defineExpose({ create: () => edit(null) })
function saved(contact: ContactCard) {
  // A new contact opens; one moved to another address book has a new id there.
  if (!editing.value) void router.push(`/contacts/${contact.id}`)
  else if (contact.id !== active.value?.id) void router.replace(`/contacts/${contact.id}`)
}
async function destroy(contact: Contact) {
  deleting.value = true
  const done = await remove(contact)
  deleting.value = false
  confirmingDelete.value = false
  if (done && active.value?.id === contact.id) close()
}

// Right-click on a person in the list.
const menuTarget = ref<Contact | null>(null)
function pickTarget(event: MouseEvent) {
  const id = Number((event.target as HTMLElement).closest<HTMLElement>('[data-contact]')?.dataset.contact)
  menuTarget.value = all.value.find(contact => contact.id === id) || null
  if (!menuTarget.value) event.preventDefault()
}
const contactMenu = computed(() => {
  const contact = menuTarget.value
  if (!contact) return []
  return [
    [
      { label: 'Edit', icon: 'i-lucide-pencil', onSelect: () => edit(contact) },
      ...(books.value.length > 1
        ? [
            {
              label: 'Move to',
              icon: 'i-lucide-folder-input',
              children: sectionMenuItems(
                collectionSections(books.value.filter(item => item.id !== contact.addressBookId)),
                'i-lucide-book-user',
                item => void moveTo(contact, item),
              ),
            },
          ]
        : []),
      ...(contact.emails[0]
        ? [
            {
              label: 'Copy email address',
              icon: 'i-lucide-copy',
              onSelect: () =>
                copy(contact.emails[0]!, { success: 'Email address copied', icon: 'i-lucide-check' }),
            },
            {
              label: 'Find mail',
              icon: 'i-lucide-mails',
              onSelect: () => router.push(mailSearch(contact.emails[0]!)),
            },
          ]
        : []),
    ],
    [
      {
        label: 'Delete…',
        icon: 'i-lucide-trash-2',
        color: 'error' as const,
        onSelect: () => {
          void router.push(`/contacts/${contact.id}`).then(() => {
            confirmingDelete.value = true
          })
        },
      },
    ],
  ]
})
watch(
  active,
  contact => {
    if (!contact) return
    void nextTick(() =>
      scroller.value?.querySelector(`[data-contact="${contact.id}"]`)?.scrollIntoView({ block: 'nearest' }),
    )
  },
  { immediate: true },
)
</script>

<template>
  <div class="pane-view">
    <aside class="side-nav" aria-label="Address books">
      <div class="side-nav-heading">
        <h2>Contacts</h2>
        <span>{{ all.length.toLocaleString('en-GB') }} people</span>
      </div>
      <button
        :class="['side-nav-item', 'tone-emerald', { active: book === null }]"
        :aria-current="book === null ? 'page' : undefined"
        @click="book = null"
      >
        <UIcon name="i-lucide-users-round" />
        <span class="side-nav-name">All contacts</span>
        <span class="side-nav-count">{{ all.length.toLocaleString('en-GB') }}</span>
      </button>
      <template v-for="section in bookSections" :key="section.label">
        <p class="side-nav-section">{{ section.label || 'Address books' }}</p>
        <button
          v-for="item in section.items"
          :key="item.id"
          :class="[
            'side-nav-item',
            'tone-sky',
            { active: book === item.id, 'drop-target': dropTarget === item.id },
          ]"
          :aria-current="book === item.id ? 'page' : undefined"
          @click="book = book === item.id ? null : item.id"
          @dragover="overDrop($event, item.id)"
          @dragleave="leaveDrop"
          @drop="dropContact($event, item)"
        >
          <UIcon name="i-lucide-book-user" />
          <span class="side-nav-name">{{ item.name }}</span>
          <span class="side-nav-count">{{ item.count.toLocaleString('en-GB') }}</span>
        </button>
      </template>
    </aside>

    <div
      ref="panes"
      :class="['pane-layout', 'ppl-panes', { 'has-active': !!active }, motion && `nav-${motion}`]"
    >
      <section class="pane ppl-list" aria-label="People">
        <header class="pane-header">
          <div class="pane-title">
            <h1>{{ books.find(item => item.id === book)?.name || 'All contacts' }}</h1>
            <UDropdownMenu :items="bookMenu" :content="{ align: 'start' }" class="ppl-title-menu">
              <UButton
                variant="ghost"
                color="neutral"
                trailing-icon="i-lucide-chevron-down"
                class="ppl-title-button"
                >{{ books.find(item => item.id === book)?.name || 'All contacts' }}</UButton
              >
            </UDropdownMenu>
            <UButton icon="i-lucide-user-plus" size="sm" class="ppl-new" @click="edit(null)"
              >New contact</UButton
            >
          </div>
          <div class="pane-subline">
            <span role="status">
              {{
                contactsQuery.isPending.value
                  ? 'Loading…'
                  : `${filtered.length.toLocaleString('en-GB')} ${filtered.length === 1 ? 'person' : 'people'}`
              }}
            </span>
          </div>
          <USelect v-model="bookChoice" :items="bookChoices" aria-label="Address book" class="mobile-only" />
          <UInput
            v-model="filter"
            icon="i-lucide-search"
            placeholder="Filter by name, company, email or phone"
            aria-label="Filter contacts"
            class="w-full"
          >
            <template v-if="filter" #trailing>
              <UButton
                icon="i-lucide-x"
                variant="link"
                color="neutral"
                size="xs"
                aria-label="Clear filter"
                @click="filter = ''"
              />
            </template>
          </UInput>
          <UAlert
            v-if="contactsQuery.error.value"
            color="error"
            variant="soft"
            description="Could not load contacts."
          />
        </header>

        <div class="ppl-body">
          <UContextMenu :items="contactMenu">
            <div ref="scroller" class="pane-scroll ppl-scroll" @contextmenu="pickTarget">
              <div v-if="contactsQuery.isPending.value" class="ppl-loading">
                <RowSkeleton :rows="8" :lines="2" />
              </div>
              <div v-else-if="!filtered.length" class="pane-empty">
                <UIcon mode="svg" :name="filter ? 'i-lucide-search-x' : 'i-lucide-contact-round'" />
                <h2>{{ filter ? `No one matches “${filter}”` : 'No contacts yet' }}</h2>
                <p>
                  {{
                    filter
                      ? 'Try a shorter name or another detail.'
                      : 'Contacts appear here once your connected address book has synchronized.'
                  }}
                </p>
              </div>
              <section
                v-for="[letter, people] in groups"
                :key="letter"
                class="ppl-group"
                :data-letter="letter"
              >
                <h2 class="ppl-letter">{{ letter }}</h2>
                <NuxtLink
                  v-for="contact in people"
                  :key="contact.id"
                  :to="`/contacts/${contact.id}`"
                  :data-contact="contact.id"
                  :class="['list-row', 'ppl-row', { active: active?.id === contact.id }]"
                  :aria-current="active?.id === contact.id ? 'page' : undefined"
                  draggable="true"
                  @dragstart="dragContact($event, contact)"
                >
                  <PersonAvatar
                    loading="lazy"
                    :name="displayName(contact)"
                    :photo="contactPhotoUrl(contact)"
                  />
                  <span class="ppl-row-copy">
                    <strong>{{ displayName(contact) }}</strong>
                    <span>{{ subtitle(contact) }}</span>
                  </span>
                  <span class="ppl-row-icons" aria-hidden="true">
                    <UIcon v-if="contact.emails.length" name="i-lucide-mail" />
                    <UIcon v-if="contact.phones.length" name="i-lucide-phone" />
                  </span>
                </NuxtLink>
              </section>
            </div>
          </UContextMenu>
          <nav v-if="letters.length > 4" class="ppl-rail" aria-label="Jump to letter">
            <button v-for="letter in letters" :key="letter" @click="jump(letter)">{{ letter }}</button>
          </nav>
        </div>
      </section>

      <section
        v-if="active"
        :key="active.id"
        class="pane ppl-detail"
        :style="personHue(displayName(active))"
        aria-label="Contact"
      >
        <div class="pane-toolbar">
          <UButton
            class="ppl-back"
            icon="i-lucide-chevron-left"
            variant="ghost"
            color="neutral"
            @click="close"
          >
            Contacts
          </UButton>
          <span class="ppl-location"><UIcon name="i-lucide-book-user" />{{ active.addressBook }}</span>
          <span class="toolbar-spacer" />
          <template v-if="!confirmingDelete">
            <UButton icon="i-lucide-pencil" variant="soft" size="sm" @click="edit(active)">Edit</UButton>
            <UButton
              icon="i-lucide-trash-2"
              variant="ghost"
              color="error"
              size="sm"
              aria-label="Delete contact"
              title="Delete contact"
              @click="confirmingDelete = true"
            />
          </template>
          <template v-else>
            <span class="ppl-confirm">Delete {{ displayName(active) }}?</span>
            <UButton color="error" size="sm" :loading="deleting" @click="destroy(active)">Delete</UButton>
            <UButton variant="ghost" color="neutral" size="sm" @click="confirmingDelete = false"
              >Cancel</UButton
            >
          </template>
          <UButton
            class="ppl-close"
            icon="i-lucide-x"
            variant="ghost"
            color="neutral"
            size="sm"
            aria-label="Close contact"
            @click="close"
          />
        </div>
        <ContactDetail
          :contact="active"
          :card="activeCard.data.value?.id === active.id ? activeCard.data.value : null"
          :name="displayName(active)"
          @edit="edit(active)"
          @compose="composeTo"
        />
      </section>

      <section v-else class="pane ppl-detail" aria-label="Contact">
        <div class="pane-empty">
          <div class="ppl-orbit" aria-hidden="true">
            <PersonAvatar
              v-for="contact in all.slice(0, 5)"
              :key="contact.id"
              :name="displayName(contact)"
              :photo="contactPhotoUrl(contact)"
            />
          </div>
          <h2>{{ all.length ? 'Pick someone to see their details' : 'Your address book' }}</h2>
          <p>
            {{
              all.length
                ? `${all.length.toLocaleString('en-GB')} people across ${books.length} address book${books.length === 1 ? '' : 's'}.`
                : 'Synchronized with your address book. Add someone with New contact.'
            }}
          </p>
        </div>
      </section>
    </div>
    <ContactDialog
      v-model:open="editorOpen"
      :contact-id="editing"
      :address-book-id="browsingBookId"
      @saved="saved"
    />
  </div>
</template>

<style>
.ppl-title-menu {
  display: none;
}

/* Phone: one title row that opens the address books, then a slim filter field. */
@media (width < 700px) {
  .ppl-list > .pane-header {
    gap: 6px;
    padding: 6px 12px 8px 4px;
  }

  .ppl-list .pane-title > h1,
  .ppl-list .pane-subline,
  .ppl-list > .pane-header > .mobile-only {
    display: none;
  }

  .ppl-title-menu {
    display: inline-flex;
  }

  .ppl-title-button {
    font-size: var(--text-title);
    font-weight: 700;
    color: var(--ui-text-highlighted);
  }

  .ppl-list > .pane-header > .w-full {
    margin-left: 8px;
  }

  /* Edit and Delete float in the corner of the contact's head instead of taking a row. */
  .ppl-detail {
    position: relative;
  }

  .ppl-detail > .pane-toolbar {
    position: absolute;
    top: 8px;
    right: 8px;
    z-index: 3;
    min-height: 0;
    padding: 0;
    background: transparent;
    border: 0;
  }

  .ppl-detail > .pane-toolbar :is(button, a) {
    background: color-mix(in sRGB, var(--ui-bg) 70%, transparent);
    backdrop-filter: blur(8px);
  }

  .ppl-list > .pane-header input {
    height: 36px;
    font-size: var(--text-body);
  }
}

.ppl-panes {
  grid-template-columns: clamp(320px, 26vw, 400px) minmax(0, 1fr);
}

/* People list */
.ppl-body {
  position: relative;
  display: flex;
  flex: 1;
  min-height: 0;
}

.ppl-scroll {
  padding: 0 6px 16px;
  scroll-padding-top: 4px;
}

.ppl-loading {
  display: grid;
  gap: 8px;
  padding: 10px;
}

.ppl-letter {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: 10px 10px 6px;
  margin: 0;
  font-size: var(--text-label);
  font-weight: 700;
  color: var(--accent);
  letter-spacing: 0.08em;
  background: var(--card-solid);
}

.ppl-row {
  display: flex;
  gap: 12px;
  align-items: center;
  padding: 8px 10px;
}

.ppl-row-copy {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.ppl-row-copy strong {
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: var(--text-small);
  font-weight: 600;
  color: var(--ui-text-highlighted);
  white-space: nowrap;
}

.ppl-row-copy span {
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: var(--text-label);
  color: var(--muted);
  white-space: nowrap;
}

.ppl-row-icons {
  display: flex;
  gap: 6px;
  color: var(--muted);
  opacity: 0.55;
}

.ppl-row-icons .iconify {
  width: 13px;
  height: 13px;
}

.ppl-rail {
  display: flex;
  flex-direction: column;
  gap: 1px;
  justify-content: center;
  padding: 6px 4px;
}

.ppl-rail button {
  width: 20px;
  padding: 1px 0;
  font-size: var(--text-tiny);
  font-weight: 700;
  color: var(--muted);
  cursor: pointer;
  border-radius: 4px;
}

.ppl-rail button:hover {
  color: var(--accent);
  background: var(--active);
}

/* Contact */
.ppl-back {
  display: none;
}

.ppl-location {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: var(--text-meta);
  color: var(--muted);
  white-space: nowrap;
}

.ppl-orbit {
  display: flex;
  margin-bottom: 10px;
}

.ppl-orbit .avatar {
  --photo: 48px;

  width: var(--photo);
  height: var(--photo);
  margin: 0 -8px;
  font-size: calc(var(--photo) / 3);
  border: 3px solid var(--card-solid);
}

.ppl-orbit .avatar:nth-child(odd) {
  transform: translateY(-6px);
}

@media (width <= 760px) {
  .ppl-panes {
    display: block;
  }

  .ppl-list,
  .ppl-detail {
    height: 100%;
  }

  .ppl-panes.has-active .ppl-list,
  .ppl-panes:not(.has-active) .ppl-detail {
    display: none;
  }

  .ppl-back {
    display: inline-flex;
  }

  .ppl-close,
  .ppl-location {
    display: none;
  }
}

/* On a phone the top bar has the back arrow and New contact. */
@media (width < 700px) {
  .ppl-back,
  .ppl-new {
    display: none;
  }

  .ppl-detail .pane-toolbar {
    justify-content: flex-end;
  }
}

.ppl-new {
  margin-left: auto;
}

.ppl-confirm {
  font-size: var(--text-small);
  font-weight: 600;
  color: var(--ui-text-highlighted);
}
</style>
