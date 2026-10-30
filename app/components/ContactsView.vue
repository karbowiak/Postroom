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
const props = defineProps<{ detail?: Contact | null; search?: string }>()
const route = useRoute()
const router = useRouter()
const request = useRequestFetch()
const toast = useToast()
const { data: session } = useNuxtData<any>('auth-session')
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
      const response = await request<any>('/api/contacts', { query: { limit: 100, offset } })
      contacts.push(...response.contacts)
      if (response.nextOffset === null || response.nextOffset === undefined) break
      offset = response.nextOffset
    }
    return contacts
  },
  staleTime: 30_000,
})
const all = computed(() => contactsQuery.data.value || [])
const books = computed(() => [...new Set(all.value.map(contact => contact.addressBook))].sort())
function displayName(contact: Contact) {
  return (
    contact.name.trim() || contact.organization || contact.emails[0] || contact.phones[0] || 'Unnamed contact'
  )
}
function letterOf(contact: Contact) {
  const first = displayName(contact).normalize('NFD').replace(/[̀-ͯ]/g, '').charAt(0).toUpperCase()
  return /[A-Z]/.test(first) ? first : '#'
}
const filtered = computed(() => {
  const terms = filter.value.toLowerCase().split(/\s+/).filter(Boolean)
  return all.value
    .filter(
      contact =>
        (!book.value || contact.addressBook === book.value) &&
        terms.every(term =>
          [contact.name, contact.organization, ...contact.emails, ...contact.phones]
            .join(' ')
            .toLowerCase()
            .includes(term),
        ),
    )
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
const active = computed(() =>
  entityId.value
    ? all.value.find(contact => contact.id === entityId.value) ||
      (props.detail?.id === entityId.value ? props.detail : null)
    : null,
)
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
    if (contact) {
      void nextTick(() =>
        scroller.value?.querySelector(`[data-contact="${contact.id}"]`)?.scrollIntoView({ block: 'nearest' }),
      )
    }
  },
  { immediate: true },
)
</script>

<template>
  <div :class="['ppl', { 'has-active': !!active }]">
    <section class="ppl-list" aria-label="Contacts">
      <header class="ppl-head">
        <div class="ppl-title">
          <h1>Contacts</h1>
          <span class="ppl-count">{{
            contactsQuery.isPending.value ? '…' : filtered.length.toLocaleString('en-GB')
          }}</span>
        </div>
        <UInput
          v-model="filter"
          icon="i-lucide-search"
          placeholder="Filter by name, company, email or phone"
          aria-label="Filter contacts"
          class="w-full"
          :ui="{ base: 'rounded-[10px]' }"
        >
          <template v-if="filter" #trailing
            ><UButton
              icon="i-lucide-x"
              variant="link"
              color="neutral"
              size="xs"
              aria-label="Clear filter"
              @click="filter = ''"
          /></template>
        </UInput>
        <div v-if="books.length > 1" class="ppl-books" role="group" aria-label="Address books">
          <button :class="{ active: !book }" :aria-pressed="!book" @click="book = ''">All</button>
          <button
            v-for="name in books"
            :key="name"
            :class="{ active: book === name }"
            :aria-pressed="book === name"
            @click="book = book === name ? '' : name"
          >
            {{ name }}
          </button>
        </div>
      </header>
      <UAlert
        v-if="contactsQuery.error.value"
        color="error"
        variant="soft"
        description="Could not load contacts."
        class="mx-3"
      />
      <div class="ppl-body">
        <div ref="scroller" class="ppl-scroll">
          <div v-if="contactsQuery.isPending.value && !all.length" class="ppl-loading">
            <USkeleton v-for="n in 8" :key="n" class="h-12 w-full" />
          </div>
          <div v-else-if="!filtered.length" class="ppl-empty">
            <UIcon :name="filter ? 'i-lucide-search-x' : 'i-lucide-contact-round'" />
            <p>{{ filter ? `No one matches “${filter}”` : 'No contacts yet' }}</p>
            <span class="muted">{{
              filter
                ? 'Try a shorter name or another detail.'
                : 'Contacts appear here once Nextcloud has synchronized.'
            }}</span>
          </div>
          <section v-for="[letter, people] in groups" :key="letter" class="ppl-group" :data-letter="letter">
            <h2 class="ppl-letter">{{ letter }}</h2>
            <NuxtLink
              v-for="contact in people"
              :key="contact.id"
              :to="`/contacts/${contact.id}`"
              :data-contact="contact.id"
              :class="['ppl-row', { active: active?.id === contact.id }]"
              :aria-current="active?.id === contact.id ? 'page' : undefined"
            >
              <span class="sender-avatar" :style="personHue(displayName(contact))">{{
                personInitials(displayName(contact))
              }}</span>
              <span class="ppl-row-copy"
                ><strong>{{ displayName(contact) }}</strong
                ><span>{{
                  contact.name && contact.organization
                    ? contact.organization
                    : contact.emails[0] || contact.phones[0] || contact.addressBook
                }}</span></span
              >
              <span class="ppl-row-icons" aria-hidden="true"
                ><UIcon v-if="contact.emails.length" name="i-lucide-mail" /><UIcon
                  v-if="contact.phones.length"
                  name="i-lucide-phone"
              /></span>
            </NuxtLink>
          </section>
        </div>
        <nav v-if="letters.length > 4" class="ppl-rail" aria-label="Jump to letter">
          <button v-for="letter in letters" :key="letter" @click="jump(letter)">{{ letter }}</button>
        </nav>
      </div>
    </section>

    <section class="ppl-detail" aria-label="Contact details">
      <article v-if="active" :key="active.id" class="ppl-card" :style="personHue(displayName(active))">
        <div class="ppl-banner">
          <UButton icon="i-lucide-arrow-left" variant="ghost" color="neutral" class="ppl-back" @click="close"
            >All contacts</UButton
          >
        </div>
        <div class="ppl-identity">
          <span class="sender-avatar ppl-avatar">{{ personInitials(displayName(active)) }}</span>
          <h1>{{ displayName(active) }}</h1>
          <p v-if="active.organization && active.name" class="muted">
            <UIcon name="i-lucide-building-2" />{{ active.organization }}
          </p>
          <div class="ppl-actions">
            <UButton
              v-if="active.emails[0]"
              :href="`mailto:${active.emails[0]}`"
              icon="i-lucide-send"
              external
              >Email</UButton
            >
            <UButton
              v-if="active.phones[0]"
              :href="`tel:${active.phones[0]}`"
              icon="i-lucide-phone"
              variant="soft"
              external
              >Call</UButton
            >
            <UButton
              v-if="active.emails[0]"
              :to="mailSearch(active.emails[0])"
              icon="i-lucide-mails"
              variant="soft"
              color="neutral"
              >Find mail</UButton
            >
          </div>
        </div>
        <div class="ppl-sections">
          <section v-if="active.emails.length" class="ppl-section">
            <h2>Email</h2>
            <div v-for="email in active.emails" :key="email" class="ppl-field">
              <span class="ppl-field-icon"><UIcon name="i-lucide-at-sign" /></span
              ><a :href="`mailto:${email}`">{{ email }}</a
              ><UButton
                icon="i-lucide-copy"
                variant="ghost"
                color="neutral"
                size="xs"
                :aria-label="`Copy ${email}`"
                @click="copy(email, 'Email address')"
              /><UButton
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
            <h2>Phone</h2>
            <div v-for="phone in active.phones" :key="phone" class="ppl-field">
              <span class="ppl-field-icon"><UIcon name="i-lucide-phone" /></span
              ><a :href="`tel:${phone}`">{{ phone }}</a
              ><UButton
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
            <h2>Note</h2>
            <p class="ppl-note">{{ active.note }}</p>
          </section>
          <section class="ppl-section">
            <h2>Address book</h2>
            <div class="ppl-field">
              <span class="ppl-field-icon"><UIcon name="i-lucide-book-user" /></span
              ><span>{{ active.addressBook }}</span
              ><UBadge variant="subtle" color="neutral" size="sm">Read only</UBadge>
            </div>
          </section>
        </div>
      </article>
      <div v-else class="ppl-placeholder">
        <div class="ppl-orbit" aria-hidden="true">
          <span
            v-for="contact in all.slice(0, 5)"
            :key="contact.id"
            class="sender-avatar"
            :style="personHue(displayName(contact))"
            >{{ personInitials(displayName(contact)) }}</span
          >
        </div>
        <h2>{{ all.length ? 'Pick someone to see their details' : 'Your address book' }}</h2>
        <p class="muted">
          {{
            all.length
              ? `${all.length.toLocaleString('en-GB')} people across ${books.length} address book${books.length === 1 ? '' : 's'}.`
              : 'Synchronized from Nextcloud, read only.'
          }}
        </p>
      </div>
    </section>
  </div>
</template>

<style>
.main-content:has(> .ppl) {
  padding: 0;
  overflow: hidden;
}
.ppl {
  display: grid;
  grid-template-columns: minmax(300px, 380px) minmax(0, 1fr);
  height: 100%;
  min-height: 0;
}
.ppl-list {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-right: 1px solid var(--line);
  background: color-mix(in oklab, var(--ui-bg-muted) 50%, transparent);
}
.ppl-head {
  display: grid;
  gap: 12px;
  padding: 18px 16px 12px;
}
.ppl-title {
  display: flex;
  align-items: baseline;
  gap: 10px;
}
.ppl-title h1 {
  margin: 0;
  font-size: 22px;
}
.ppl-count {
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--active);
  color: var(--accent);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.ppl-books {
  display: flex;
  gap: 6px;
  overflow-x: auto;
  padding-bottom: 2px;
}
.ppl-books button {
  flex-shrink: 0;
  padding: 3px 10px;
  border-radius: 999px;
  border: 1px solid var(--line);
  font-size: 11px;
  color: var(--muted);
  cursor: pointer;
  transition: all 0.15s;
}
.ppl-books button:hover {
  color: var(--ui-text-highlighted);
}
.ppl-books button.active {
  background: var(--grad-soft), var(--active);
  color: var(--accent);
  border-color: rgb(52 211 153 / 0.35);
}
.ppl-body {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
}
.ppl-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 0 10px 20px;
  scroll-padding-top: 4px;
}
.ppl-letter {
  position: sticky;
  top: 0;
  z-index: 1;
  margin: 0;
  padding: 10px 10px 6px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: var(--accent);
  background: linear-gradient(var(--ui-bg) 70%, transparent);
}
.ppl-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 10px;
  border-radius: 10px;
  transition: background 0.12s;
}
.ppl-row:hover {
  background: var(--grad-soft), var(--subtle);
}
.ppl-row.active {
  background: var(--grad-soft), var(--active);
}
.ppl-row.active::before {
  content: '';
  position: absolute;
  left: -10px;
  top: 9px;
  bottom: 9px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--grad);
  box-shadow: 0 0 10px var(--glow);
}
.ppl-row .sender-avatar {
  width: 36px;
  height: 36px;
  margin: 0;
  font-size: 12px;
}
.ppl-row-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}
.ppl-row-copy strong {
  font-size: 13px;
  font-weight: 600;
  color: var(--ui-text-highlighted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ppl-row-copy span {
  font-size: 11px;
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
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
  justify-content: center;
  padding: 6px 4px;
  gap: 1px;
}
.ppl-rail button {
  width: 20px;
  padding: 1px 0;
  border-radius: 4px;
  font-size: 9px;
  font-weight: 700;
  color: var(--muted);
  cursor: pointer;
}
.ppl-rail button:hover {
  color: var(--accent);
  background: var(--active);
}
.ppl-loading {
  display: grid;
  gap: 8px;
  padding: 10px;
}
.ppl-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 50px 20px;
  text-align: center;
  font-size: 12px;
}
.ppl-empty .iconify {
  width: 26px;
  height: 26px;
  color: var(--accent);
}
.ppl-empty p {
  font-size: 14px;
  color: var(--ui-text-highlighted);
}

.ppl-detail {
  min-width: 0;
  overflow-y: auto;
  padding: 24px;
}
.ppl-card {
  max-width: 720px;
  margin: 0 auto;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 20px;
  background: var(--card);
  box-shadow: var(--card-shadow);
  animation: postroom-rise 0.24s ease-out both;
}
.ppl-banner {
  position: relative;
  height: 128px;
  background:
    radial-gradient(90% 160% at 10% 0%, oklch(0.7 0.15 var(--avatar-h) / 0.75), transparent 60%),
    radial-gradient(80% 160% at 90% 10%, oklch(0.62 0.15 calc(var(--avatar-h) + 60) / 0.55), transparent 65%),
    linear-gradient(
      135deg,
      oklch(0.5 0.1 var(--avatar-h) / 0.35),
      oklch(0.45 0.1 calc(var(--avatar-h) + 40) / 0.25)
    );
}
.ppl-back {
  position: absolute;
  top: 12px;
  left: 12px;
  display: none;
}
.ppl-identity {
  padding: 0 28px 22px;
  margin-top: -44px;
  position: relative;
}
.ppl-identity .ppl-avatar {
  display: flex;
  width: 88px;
  height: 88px;
  margin: 0 0 14px;
  border-radius: 26px;
  font-size: 30px;
  border: 4px solid var(--ui-bg);
  box-shadow: 0 12px 30px -10px oklch(0.35 0.1 var(--avatar-h) / 0.7);
}
.ppl-identity h1 {
  margin: 0;
  font-size: 28px;
  overflow-wrap: anywhere;
}
.ppl-identity > p {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-top: 6px;
  font-size: 14px;
}
.ppl-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 18px;
}
.ppl-sections {
  display: grid;
  gap: 4px;
  padding: 6px 28px 26px;
  border-top: 1px solid var(--line);
}
.ppl-section h2 {
  margin: 18px 0 8px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--muted);
}
.ppl-field {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 7px 8px;
  margin: 0 -8px;
  border-radius: 10px;
  font-size: 14px;
  transition: background 0.12s;
}
.ppl-field:hover {
  background: var(--subtle);
}
.ppl-field > a,
.ppl-field > span:nth-child(2) {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--ui-text-highlighted);
}
.ppl-field > a:hover {
  color: var(--accent);
}
.ppl-field-icon {
  display: grid;
  place-items: center;
  flex-shrink: 0;
  width: 32px;
  height: 32px;
  border-radius: 9px;
  background: oklch(0.68 0.13 var(--avatar-h) / 0.14);
  color: oklch(0.7 0.13 var(--avatar-h));
}
.ppl-note {
  font-size: 13px;
  line-height: 1.7;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.ppl-placeholder {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  height: 100%;
  text-align: center;
}
.ppl-placeholder h2 {
  font-size: 18px;
  font-weight: 600;
  color: var(--ui-text-highlighted);
}
.ppl-orbit {
  display: flex;
  margin-bottom: 14px;
}
.ppl-orbit .sender-avatar {
  width: 52px;
  height: 52px;
  margin: 0 -8px;
  font-size: 16px;
  border: 3px solid var(--ui-bg);
}
.ppl-orbit .sender-avatar:nth-child(odd) {
  transform: translateY(-6px);
}

@media (max-width: 900px) {
  .ppl {
    grid-template-columns: 1fr;
  }
  .ppl.has-active .ppl-list {
    display: none;
  }
  .ppl:not(.has-active) .ppl-detail {
    display: none;
  }
  .ppl-detail {
    padding: 14px 12px;
  }
  .ppl-back {
    display: inline-flex;
  }
  .ppl-identity,
  .ppl-sections {
    padding-inline: 18px;
  }
}
</style>
