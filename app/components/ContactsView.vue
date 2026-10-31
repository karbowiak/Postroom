<script setup lang="ts">
import { useQuery } from '@pinia/colada'
import { personHue, personInitials } from '~/utils/people'
import { parseWorkspacePath } from '~/utils/workspace-routes'

type Contact = {
  id: number
  addressBook: string
  name: string
  emails: string[]
  phones: string[]
  organization: string
  note: string
}
type ContactPage = { contacts: Contact[]; nextOffset: number | null }

const props = defineProps<{ detail?: Contact | null; search?: string }>()
const route = useRoute()
const router = useRouter()
const request = useRequestFetch()
const toast = useToast()
const { data: session } = useNuxtData<{ user?: { accountId?: string } }>('auth-session')
const accountId = session.value?.user?.accountId || ''
const filter = ref(props.search || '')
const book = ref('')
watch(
  () => props.search,
  value => {
    filter.value = value || ''
  },
)

const contactsQuery = useQuery({
  key: () => [accountId, 'contacts-directory'],
  query: async () => {
    const contacts: Contact[] = []
    // The directory is local and small enough to hold in full, so filtering is instant.
    for (let offset = 0, page = 0; page < 50; page++) {
      const response = await request<ContactPage>('/api/contacts', { query: { limit: 100, offset } })
      contacts.push(...response.contacts)
      if (response.nextOffset === null || response.nextOffset === undefined) break
      offset = response.nextOffset
    }
    return contacts
  },
  staleTime: 30_000,
})

const all = computed(() => contactsQuery.data.value || [])
const books = computed(() => {
  const counts = new Map<string, number>()
  for (const contact of all.value) counts.set(contact.addressBook, (counts.get(contact.addressBook) || 0) + 1)
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, count]) => ({ name, count }))
})
// Select items cannot use an empty value, so "all" gets its own sentinel.
const allBooks = '__all__'
const bookChoices = computed(() => [
  { label: 'All contacts', value: allBooks },
  ...books.value.map(item => ({ label: item.name, value: item.name })),
])
const bookChoice = computed({
  get: () => book.value || allBooks,
  set: value => {
    book.value = value === allBooks ? '' : value
  },
})

function displayName(contact: Contact) {
  return (
    contact.name.trim() || contact.organization || contact.emails[0] || contact.phones[0] || 'Unnamed contact'
  )
}
function subtitle(contact: Contact) {
  if (contact.name && contact.organization) return contact.organization
  return contact.emails[0] || contact.phones[0] || contact.addressBook
}
function letterOf(contact: Contact) {
  const first = displayName(contact).normalize('NFD').replace(/\p{M}/gu, '').charAt(0).toUpperCase()
  return /[A-Z]/.test(first) ? first : '#'
}

const filtered = computed(() => {
  const terms = filter.value.toLowerCase().split(/\s+/).filter(Boolean)
  return all.value
    .filter(contact => !book.value || contact.addressBook === book.value)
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
async function copy(value: string, label: string) {
  try {
    await navigator.clipboard.writeText(value)
    toast.add({ title: `${label} copied`, icon: 'i-lucide-check' })
  } catch {
    toast.add({ title: 'Could not copy to the clipboard', color: 'warning' })
  }
}
function mailSearch(email: string) {
  return { path: '/mail/all', query: { q: email } }
}
function close() {
  void router.push('/contacts')
}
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
        :class="['side-nav-item', 'tone-emerald', { active: !book }]"
        :aria-current="!book ? 'page' : undefined"
        @click="book = ''"
      >
        <UIcon name="i-lucide-users-round" />
        <span class="side-nav-name">All contacts</span>
        <span class="side-nav-count">{{ all.length.toLocaleString('en-GB') }}</span>
      </button>
      <template v-if="books.length">
        <p class="side-nav-section">Address books</p>
        <button
          v-for="item in books"
          :key="item.name"
          :class="['side-nav-item', 'tone-sky', { active: book === item.name }]"
          :aria-current="book === item.name ? 'page' : undefined"
          @click="book = book === item.name ? '' : item.name"
        >
          <UIcon name="i-lucide-book-user" />
          <span class="side-nav-name">{{ item.name }}</span>
          <span class="side-nav-count">{{ item.count.toLocaleString('en-GB') }}</span>
        </button>
      </template>
    </aside>

    <div :class="['pane-layout', 'ppl-panes', { 'has-active': !!active }]">
      <section class="pane ppl-list" aria-label="People">
        <header class="pane-header">
          <div class="pane-title">
            <h1>{{ book || 'All contacts' }}</h1>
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
          <div ref="scroller" class="pane-scroll ppl-scroll">
            <div v-if="contactsQuery.isPending.value" class="ppl-loading">
              <USkeleton v-for="n in 8" :key="n" class="h-12 w-full" />
            </div>
            <div v-else-if="!filtered.length" class="pane-empty">
              <UIcon :name="filter ? 'i-lucide-search-x' : 'i-lucide-contact-round'" />
              <h2>{{ filter ? `No one matches “${filter}”` : 'No contacts yet' }}</h2>
              <p>
                {{
                  filter
                    ? 'Try a shorter name or another detail.'
                    : 'Contacts appear here once Nextcloud has synchronized.'
                }}
              </p>
            </div>
            <section v-for="[letter, people] in groups" :key="letter" class="ppl-group" :data-letter="letter">
              <h2 class="ppl-letter">{{ letter }}</h2>
              <NuxtLink
                v-for="contact in people"
                :key="contact.id"
                :to="`/contacts/${contact.id}`"
                :data-contact="contact.id"
                :class="['list-row', 'ppl-row', { active: active?.id === contact.id }]"
                :aria-current="active?.id === contact.id ? 'page' : undefined"
              >
                <span class="avatar" :style="personHue(displayName(contact))">{{
                  personInitials(displayName(contact))
                }}</span>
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
        <article class="pane-scroll">
          <div class="ppl-band" />
          <div class="ppl-identity">
            <span class="avatar ppl-avatar">{{ personInitials(displayName(active)) }}</span>
            <h2>{{ displayName(active) }}</h2>
            <p v-if="active.organization && active.name">
              <UIcon name="i-lucide-building-2" />{{ active.organization }}
            </p>
            <div class="ppl-actions">
              <UButton
                v-if="active.emails[0]"
                :href="`mailto:${active.emails[0]}`"
                icon="i-lucide-send"
                external
              >
                Email
              </UButton>
              <UButton
                v-if="active.phones[0]"
                :href="`tel:${active.phones[0]}`"
                icon="i-lucide-phone"
                variant="soft"
                external
              >
                Call
              </UButton>
              <UButton
                v-if="active.emails[0]"
                :to="mailSearch(active.emails[0])"
                icon="i-lucide-mails"
                variant="soft"
                color="neutral"
              >
                Find mail
              </UButton>
            </div>
          </div>
          <div class="ppl-sections">
            <section v-if="active.emails.length" class="ppl-section">
              <h3>Email</h3>
              <div v-for="email in active.emails" :key="email" class="ppl-field">
                <span class="ppl-field-icon"><UIcon name="i-lucide-at-sign" /></span>
                <a :href="`mailto:${email}`">{{ email }}</a>
                <UButton
                  icon="i-lucide-copy"
                  variant="ghost"
                  color="neutral"
                  size="xs"
                  :aria-label="`Copy ${email}`"
                  @click="copy(email, 'Email address')"
                />
                <UButton
                  :to="mailSearch(email)"
                  icon="i-lucide-search"
                  variant="ghost"
                  color="neutral"
                  size="xs"
                  :aria-label="`Find mail with ${email}`"
                />
              </div>
            </section>
            <section v-if="active.phones.length" class="ppl-section">
              <h3>Phone</h3>
              <div v-for="phone in active.phones" :key="phone" class="ppl-field">
                <span class="ppl-field-icon"><UIcon name="i-lucide-phone" /></span>
                <a :href="`tel:${phone}`">{{ phone }}</a>
                <UButton
                  icon="i-lucide-copy"
                  variant="ghost"
                  color="neutral"
                  size="xs"
                  :aria-label="`Copy ${phone}`"
                  @click="copy(phone, 'Phone number')"
                />
              </div>
            </section>
            <section v-if="active.note" class="ppl-section">
              <h3>Note</h3>
              <p class="ppl-note">{{ active.note }}</p>
            </section>
          </div>
        </article>
      </section>

      <section v-else class="pane ppl-detail" aria-label="Contact">
        <div class="pane-empty">
          <div class="ppl-orbit" aria-hidden="true">
            <span
              v-for="contact in all.slice(0, 5)"
              :key="contact.id"
              class="avatar"
              :style="personHue(displayName(contact))"
              >{{ personInitials(displayName(contact)) }}</span
            >
          </div>
          <h2>{{ all.length ? 'Pick someone to see their details' : 'Your address book' }}</h2>
          <p>
            {{
              all.length
                ? `${all.length.toLocaleString('en-GB')} people across ${books.length} address book${books.length === 1 ? '' : 's'}.`
                : 'Synchronized from Nextcloud, read only.'
            }}
          </p>
        </div>
      </section>
    </div>
  </div>
</template>

<style>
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
  font-size: 11px;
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
  font-size: 13px;
  font-weight: 600;
  color: var(--ui-text-highlighted);
  white-space: nowrap;
}

.ppl-row-copy span {
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 11px;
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
  font-size: 9px;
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
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
}

.ppl-band {
  height: 96px;
  background:
    radial-gradient(90% 160% at 10% 0%, oklch(70% 0.15 var(--avatar-h) / 60%), transparent 60%),
    radial-gradient(80% 160% at 90% 10%, oklch(62% 0.15 calc(var(--avatar-h) + 60) / 40%), transparent 65%);
}

.ppl-identity {
  position: relative;
  max-width: 720px;
  padding: 0 28px 22px;
  margin-top: -40px;
}

.ppl-identity .ppl-avatar {
  width: 80px;
  height: 80px;
  margin-bottom: 14px;
  font-size: 28px;
  border: 4px solid var(--card-solid);
  border-radius: 24px;
  box-shadow: 0 12px 30px -10px oklch(35% 0.1 var(--avatar-h) / 70%);
}

.ppl-identity h2 {
  font-size: 26px;
  font-weight: 650;
  color: var(--ui-text-highlighted);
  letter-spacing: -0.02em;
  overflow-wrap: anywhere;
}

.ppl-identity > p {
  display: flex;
  gap: 7px;
  align-items: center;
  margin-top: 6px;
  font-size: 14px;
  color: var(--muted);
}

.ppl-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 18px;
}

.ppl-sections {
  display: grid;
  gap: 4px;
  max-width: 720px;
  padding: 6px 28px 28px;
  border-top: 1px solid var(--line);
}

.ppl-section h3 {
  margin: 18px 0 8px;
  font-size: 11px;
  font-weight: 600;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}

.ppl-field {
  display: flex;
  gap: 12px;
  align-items: center;
  padding: 7px 8px;
  margin: 0 -8px;
  font-size: 14px;
  border-radius: var(--radius-row);
  transition: background 0.12s;
}

.ppl-field:hover {
  background: var(--hover);
}

.ppl-field > a {
  flex: 1;
  min-width: 0;
  color: var(--ui-text-highlighted);
  overflow-wrap: anywhere;
}

.ppl-field > a:hover {
  color: var(--accent);
}

.ppl-field-icon {
  display: grid;
  flex-shrink: 0;
  place-items: center;
  width: 32px;
  height: 32px;
  color: oklch(70% 0.13 var(--avatar-h));
  background: oklch(68% 0.13 var(--avatar-h) / 14%);
  border-radius: 9px;
}

.ppl-note {
  font-family: var(--reading-font);
  font-size: 13px;
  line-height: 1.7;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.ppl-orbit {
  display: flex;
  margin-bottom: 10px;
}

.ppl-orbit .avatar {
  width: 48px;
  height: 48px;
  margin: 0 -7px;
  font-size: 15px;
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

  .ppl-identity,
  .ppl-sections {
    padding-inline: 18px;
  }
}
</style>
