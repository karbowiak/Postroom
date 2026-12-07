<script setup lang="ts">
import {
  type ContactField,
  type FieldSpec,
  CUSTOM_PROPERTY,
  contactFields,
  fieldSpec,
  genderOptions,
} from '../../shared/contact-fields'
import { type ContactCard, type ContactDraft, contactPhotoUrl } from '~/composables/useContactEditing'
import { typeLabel } from '~/utils/contact-format'
import { personHue, personInitials } from '~/utils/people'

/** Edits the contact with `contactId`, or creates one in `addressBookId` when it is null. */
const props = defineProps<{ contactId: number | null; addressBookId?: number }>()
const emit = defineEmits<{ saved: [contact: ContactCard] }>()
const open = defineModel<boolean>('open', { default: false })
const { addressBooks, save } = useContactEditing()
const cardQuery = useContactCard(computed(() => props.contactId ?? undefined))
const card = computed(() =>
  props.contactId && cardQuery.data.value?.id === props.contactId ? cardQuery.data.value : null,
)

type Row = ContactField & { key: number }
type Form = {
  addressBookId: number
  displayName: string
  /** Follow the structured name, as Nextcloud does, until someone types their own display name. */
  autoName: boolean
  rows: Row[]
  /** A new data URL, null once removed, undefined while unchanged. */
  photo: string | null | undefined
}
let nextKey = 0
/** Sizes of the structured values the identity block edits directly. */
const shapes: Record<string, number> = { n: 5, org: 2, adr: 7, gender: 2 }
const preferredBook = computed(() => {
  const list = addressBooks.value || []
  return list.find(item => item.isDefault) ?? list[0]
})
const form = ref<Form>(fromCard(null))
const busy = ref(false)
const moreName = ref(false)
const picker = ref<HTMLInputElement>()
const isNew = computed(() => !props.contactId)
const loading = computed(() => !!props.contactId && !card.value)
/** With several accounts, same-named address books are told apart by their account. */
const bookItems = computed(() => {
  const books = addressBooks.value || []
  const several = new Set(books.map(book => book.accountId)).size > 1
  return books.map(book => ({
    label: several && book.accountLabel ? `${book.name} · ${book.accountLabel}` : book.name,
    value: book.id,
  }))
})

function row(field: Partial<ContactField> & { name: string }): Row {
  const size = shapes[field.name] || 1
  const value = [...(field.value || [])]
  while (value.length < size) value.push('')
  return { types: [], pref: false, label: '', ...field, value, key: nextKey++ }
}
function composed(rows: Row[]) {
  const value = (name: string) => rows.find(item => item.name === name)?.value || []
  const [family = '', given = '', middle = '', prefix = '', suffix = ''] = value('n')
  const person = [prefix, given, middle, family, suffix]
    .map(part => part.trim())
    .filter(Boolean)
    .join(' ')
  return person || value('org')[0]?.trim() || value('email')[0]?.trim() || ''
}
function fromCard(source: ContactCard | null): Form {
  const rows = (source?.fields || []).map(field => row(field))
  // The identity block always edits a name, company and title, present or not.
  for (const name of ['n', 'org', 'title']) {
    if (!rows.some(item => item.name === name)) rows.push(row({ name }))
  }
  if (!source) rows.push(row({ name: 'email' }), row({ name: 'tel', types: ['cell'] }))
  const displayName = source?.displayName || ''
  return {
    addressBookId: source?.addressBookId ?? props.addressBookId ?? preferredBook.value?.id ?? 0,
    displayName,
    autoName: !displayName || displayName === composed(rows),
    rows,
    photo: undefined,
  }
}
watch(
  () => [open.value, card.value],
  () => {
    if (open.value && (isNew.value || card.value)) {
      form.value = fromCard(card.value)
      moreName.value = false
    }
  },
  { immediate: true },
)
watch(preferredBook, item => {
  if (isNew.value && !form.value.addressBookId && item) form.value.addressBookId = item.id
})

const nameRow = computed(() => form.value.rows.find(item => item.name === 'n')!)
const orgRow = computed(() => form.value.rows.find(item => item.name === 'org')!)
const titleRow = computed(() => form.value.rows.find(item => item.name === 'title')!)
const shownName = computed(
  () => (form.value.autoName ? composed(form.value.rows) : form.value.displayName) || 'New contact',
)
const displayNameModel = computed({
  get: () => (form.value.autoName ? composed(form.value.rows) : form.value.displayName),
  set: value => {
    form.value.displayName = value
    form.value.autoName = !value.trim()
  },
})
const preview = computed(() => {
  if (form.value.photo !== undefined) return form.value.photo || undefined
  return card.value ? contactPhotoUrl(card.value) : undefined
})

/** The editor's sections, in card order. Name, company and title live in the identity block. */
const sections: { id: FieldSpec['section']; title: string; icon: string }[] = [
  { id: 'contact', title: 'Contact', icon: 'i-lucide-contact-round' },
  { id: 'address', title: 'Address', icon: 'i-lucide-map-pin' },
  { id: 'online', title: 'Online', icon: 'i-lucide-globe' },
  { id: 'dates', title: 'Dates', icon: 'i-lucide-calendar-heart' },
  { id: 'work', title: 'Work', icon: 'i-lucide-building-2' },
  { id: 'personal', title: 'Personal', icon: 'i-lucide-user-round' },
  { id: 'custom', title: 'Custom fields', icon: 'i-lucide-text-cursor-input' },
  { id: 'notes', title: 'Notes', icon: 'i-lucide-sticky-note' },
]
const IDENTITY = new Set(['n', 'org', 'title'])
const rowsIn = (section: string) =>
  form.value.rows.filter(item => !IDENTITY.has(item.name) && fieldSpec(item.name)?.section === section)
const shown = computed(() =>
  sections.map(section => ({ ...section, rows: rowsIn(section.id) })).filter(section => section.rows.length),
)

const addMenu = computed(() => {
  const present = new Set(form.value.rows.map(item => item.name))
  const entries = Object.entries(contactFields) as [string, FieldSpec][]
  return [
    ...sections
      .filter(section => section.id !== 'custom')
      .map(section =>
        entries
          .filter(
            ([name, spec]) => spec.section === section.id && !IDENTITY.has(name) && name !== 'x-anniversary',
          )
          .map(([name, spec]) => ({
            label: spec.label,
            icon: spec.icon,
            disabled: !spec.multiple && present.has(name),
            onSelect: () => add(name),
          })),
      )
      .filter(group => group.length),
    [{ label: 'Custom field', icon: 'i-lucide-text-cursor-input', onSelect: () => add(CUSTOM_PROPERTY) }],
  ]
})
function add(name: string) {
  const spec = fieldSpec(name)!
  form.value.rows.push(row({ name, types: spec.types?.[0] && name !== 'related' ? [spec.types[0]] : [] }))
  void nextTick(() => {
    const inputs = document.querySelectorAll<HTMLElement>(
      '.contact-editor-row:last-of-type input, .contact-editor-row:last-of-type textarea',
    )
    ;[...inputs].find(input => !input.closest('.contact-editor-tag'))?.focus()
  })
}
function removeRow(target: Row) {
  form.value.rows = form.value.rows.filter(item => item !== target)
}

const CUSTOM_TAG = '__custom'
// Select items cannot use an empty value, so "no type" gets its own sentinel.
const NO_TAG = '__none'
function tagItems(target: Row) {
  const spec = fieldSpec(target.name)!
  const types = [...new Set([...(spec.types || []), ...target.types])]
  return [
    { label: 'No type', value: NO_TAG },
    ...types.map(type => ({ label: typeLabel(type) || type, value: type })),
    { label: 'Custom label…', value: CUSTOM_TAG },
  ]
}
function tagValue(target: Row) {
  return target.label ? CUSTOM_TAG : target.types[0] || NO_TAG
}
function setTag(target: Row, value: string) {
  if (value === CUSTOM_TAG) {
    target.label = target.label || typeLabel(target.types[0] || '') || 'Label'
    return
  }
  target.label = ''
  if (value === NO_TAG) {
    target.types = []
    return
  }
  // Keep the companions of the first type (cell,voice becomes text,voice), just swap the main one.
  target.types = value ? [value, ...target.types.slice(1).filter(type => type !== value)] : []
}

const dateMode = (target: Row) => (/^--/.test(target.value[0] || '') ? 'text' : 'date')

/** Crops the picked image to a centred square and re-encodes it small enough for a vCard. */
async function pickPhoto(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  try {
    const bitmap = await createImageBitmap(file)
    const side = Math.min(bitmap.width, bitmap.height)
    const size = Math.min(side, 512)
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = size
    const x = (bitmap.width - side) / 2
    const y = (bitmap.height - side) / 2
    canvas.getContext('2d')!.drawImage(bitmap, x, y, side, side, 0, 0, size, size)
    bitmap.close()
    form.value.photo = canvas.toDataURL('image/jpeg', 0.86)
  } catch {
    useToast().add({ title: 'That image could not be read', color: 'warning' })
  }
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const blank = (target: ContactField) => target.value.every(part => !part.trim())
const problem = computed(() => {
  if (loading.value) return 'Loading…'
  if (!shownName.value.trim() || shownName.value === 'New contact') return 'Add a name, company or email.'
  if (isNew.value && !form.value.addressBookId) return 'Choose an address book.'
  const bad = form.value.rows.find(
    item => item.name === 'email' && !blank(item) && !EMAIL.test(item.value[0]!.trim()),
  )
  if (bad) return `“${bad.value[0]}” is not an email address.`
  const unlabelled = form.value.rows.find(
    item => fieldSpec(item.name)?.section === 'custom' && !blank(item) && !item.label.trim(),
  )
  return unlabelled ? 'Give each custom field a label.' : ''
})

const strip = (rows: Row[]): ContactField[] =>
  rows.filter(item => !blank(item)).map(({ key: _key, ...field }) => field)
/** A new contact sends everything; an edit sends only what changed, so untouched vCard data stays put. */
function draft(): ContactDraft {
  const value = form.value
  const fields = strip(value.rows)
  const displayName = value.autoName ? '' : value.displayName.trim()
  if (!card.value) {
    return { addressBookId: value.addressBookId, displayName, fields, photo: value.photo ?? null }
  }
  const changed: ContactDraft = {}
  if (JSON.stringify(fields) !== JSON.stringify(card.value.fields)) changed.fields = fields
  const name = displayName || composed(value.rows)
  if (name !== card.value.displayName) changed.displayName = displayName
  if (value.photo !== undefined) changed.photo = value.photo
  // Another address book, possibly in another account: the contact moves there.
  if (value.addressBookId !== card.value.addressBookId) changed.addressBookId = value.addressBookId
  return changed
}

async function submit() {
  if (problem.value || busy.value) return
  const body = draft()
  if (card.value && !Object.keys(body).length) {
    open.value = false
    return
  }
  busy.value = true
  const saved = await save(body, props.contactId ?? undefined)
  busy.value = false
  if (saved) {
    emit('saved', saved)
    open.value = false
  }
}
</script>

<template>
  <PostroomModal
    v-model:open="open"
    :title="isNew ? 'New contact' : 'Edit contact'"
    description="Create or edit a contact. Changes save to your connected address book."
    :close-on-outside="false"
    :ui="{
      content: 'contact-editor-panel',
      header: 'cal-dialog-header',
      description: 'sr-only',
      wrapper: 'cal-dialog-heading-wrap',
    }"
  >
    <template #title>
      <span class="cal-dialog-heading contact-editor-heading">
        {{ isNew ? 'New contact' : 'Edit contact' }}
      </span>
    </template>
    <template #close
      ><UButton
        icon="i-lucide-x"
        variant="ghost"
        color="neutral"
        aria-label="Close without saving"
        :disabled="busy"
    /></template>
    <template #body>
      <div v-if="loading" class="contact-editor-loading">
        <USkeleton class="h-28 w-28 rounded-3xl" />
        <USkeleton v-for="n in 4" :key="n" class="h-9 w-full" />
      </div>
      <form v-else class="contact-editor" :style="personHue(shownName)" @submit.prevent="submit">
        <section class="contact-editor-identity">
          <div class="contact-editor-photo-wrap">
            <button
              type="button"
              class="avatar contact-editor-photo"
              :aria-label="preview ? 'Change photo' : 'Add photo'"
              @click="picker?.click()"
            >
              <img v-if="preview" :src="preview" alt="" />
              <template v-else>{{ personInitials(shownName) }}</template>
              <span class="contact-editor-photo-hint"><UIcon name="i-lucide-camera" /></span>
            </button>
            <input ref="picker" type="file" accept="image/*" hidden @change="pickPhoto" />
            <UButton
              v-if="preview"
              size="xs"
              variant="link"
              color="neutral"
              icon="i-lucide-image-off"
              @click="form.photo = null"
              >Remove</UButton
            >
          </div>
          <div class="contact-editor-names">
            <div class="contact-editor-pair">
              <UInput v-model="nameRow.value[1]" placeholder="First name" aria-label="First name" autofocus />
              <UInput v-model="nameRow.value[0]" placeholder="Last name" aria-label="Last name" />
            </div>
            <div v-if="moreName" class="contact-editor-triple">
              <UInput v-model="nameRow.value[3]" placeholder="Prefix" aria-label="Prefix" />
              <UInput v-model="nameRow.value[2]" placeholder="Middle names" aria-label="Middle names" />
              <UInput v-model="nameRow.value[4]" placeholder="Suffix" aria-label="Suffix" />
            </div>
            <UInput
              v-model="displayNameModel"
              icon="i-lucide-id-card"
              placeholder="Display name"
              aria-label="Display name"
              :ui="{ trailing: 'pe-1' }"
            >
              <template #trailing>
                <span class="contact-editor-hint">{{ form.autoName ? 'from name' : 'custom' }}</span>
              </template>
            </UInput>
            <div class="contact-editor-pair">
              <UInput
                v-model="orgRow.value[0]"
                icon="i-lucide-building-2"
                placeholder="Company"
                aria-label="Company"
              />
              <UInput v-model="orgRow.value[1]" placeholder="Department" aria-label="Department" />
            </div>
            <UInput
              v-model="titleRow.value[0]"
              icon="i-lucide-briefcase"
              placeholder="Job title"
              aria-label="Job title"
            />
            <div class="contact-editor-name-tools">
              <UButton
                size="xs"
                variant="link"
                color="neutral"
                :icon="moreName ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
                @click="moreName = !moreName"
                >{{ moreName ? 'Fewer name fields' : 'Prefix, middle name, suffix' }}</UButton
              >
              <label v-if="bookItems.length > 1" class="contact-editor-book">
                <UIcon name="i-lucide-book-user" />
                <USelect
                  v-model="form.addressBookId"
                  :items="bookItems"
                  size="sm"
                  aria-label="Address book"
                />
              </label>
            </div>
          </div>
        </section>

        <section v-for="section in shown" :key="section.id" class="contact-editor-section">
          <h3><UIcon :name="section.icon" />{{ section.title }}</h3>
          <div v-for="item in section.rows" :key="item.key" class="contact-editor-row">
            <div class="contact-editor-tag">
              <UInput
                v-if="section.id === 'custom' || (item.label && fieldSpec(item.name)?.types) || item.label"
                v-model="item.label"
                size="sm"
                placeholder="Label"
                aria-label="Label"
              >
                <template v-if="fieldSpec(item.name)?.types" #trailing>
                  <UButton
                    icon="i-lucide-x"
                    size="xs"
                    variant="link"
                    color="neutral"
                    aria-label="Use a type instead"
                    @click="setTag(item, item.types[0] || '')"
                  />
                </template>
              </UInput>
              <USelect
                v-else-if="fieldSpec(item.name)?.types"
                :model-value="tagValue(item)"
                :items="tagItems(item)"
                size="sm"
                :aria-label="`${fieldSpec(item.name)?.label} type`"
                @update:model-value="setTag(item, String($event))"
              />
              <span v-else class="contact-editor-static"
                ><UIcon :name="fieldSpec(item.name)?.icon || 'i-lucide-dot'" />{{
                  fieldSpec(item.name)?.label
                }}</span
              >
            </div>

            <div class="contact-editor-value">
              <div v-if="item.name === 'adr'" class="contact-editor-address">
                <UInput v-model="item.value[2]" placeholder="Street" aria-label="Street" class="span-2" />
                <UInput
                  v-model="item.value[1]"
                  placeholder="Apartment, floor"
                  aria-label="Extended address"
                />
                <UInput v-model="item.value[0]" placeholder="PO box" aria-label="PO box" />
                <UInput v-model="item.value[5]" placeholder="Postal code" aria-label="Postal code" />
                <UInput v-model="item.value[3]" placeholder="City" aria-label="City" />
                <UInput v-model="item.value[4]" placeholder="Region" aria-label="Region" />
                <UInput v-model="item.value[6]" placeholder="Country" aria-label="Country" />
              </div>
              <div v-else-if="item.name === 'gender'" class="contact-editor-pair">
                <USelect v-model="item.value[0]" :items="genderOptions" placeholder="Sex" aria-label="Sex" />
                <UInput
                  v-model="item.value[1]"
                  placeholder="Identity (optional)"
                  aria-label="Gender identity"
                />
              </div>
              <UInputTags
                v-else-if="fieldSpec(item.name)?.shape === 'list'"
                v-model="item.value"
                :placeholder="item.name === 'categories' ? 'Add a group' : 'Add a nickname'"
                :aria-label="fieldSpec(item.name)?.label"
              />
              <textarea
                v-else-if="fieldSpec(item.name)?.input === 'textarea'"
                v-model="item.value[0]"
                class="cal-dialog-description contact-editor-note"
                aria-label="Notes"
                maxlength="20000"
              />
              <UInput
                v-else-if="fieldSpec(item.name)?.input === 'date'"
                v-model="item.value[0]"
                :type="dateMode(item)"
                :placeholder="dateMode(item) === 'text' ? '--MM-DD' : undefined"
                :aria-label="fieldSpec(item.name)?.label"
              />
              <UInput
                v-else
                v-model="item.value[0]"
                :type="fieldSpec(item.name)?.input || 'text'"
                :placeholder="fieldSpec(item.name)?.placeholder"
                :aria-label="item.label || fieldSpec(item.name)?.label"
              />
            </div>

            <div class="contact-editor-tools">
              <UButton
                v-if="fieldSpec(item.name)?.multiple && section.id !== 'custom'"
                :icon="'i-lucide-star'"
                :class="{ 'contact-editor-pref': item.pref }"
                variant="ghost"
                color="neutral"
                size="sm"
                :aria-pressed="item.pref"
                :aria-label="item.pref ? 'Preferred' : 'Make preferred'"
                :title="item.pref ? 'Preferred' : 'Make preferred'"
                @click="item.pref = !item.pref"
              />
              <UButton
                icon="i-lucide-trash-2"
                variant="ghost"
                color="neutral"
                size="sm"
                :aria-label="`Remove ${fieldSpec(item.name)?.label}`"
                @click="removeRow(item)"
              />
            </div>
          </div>
        </section>

        <p class="contact-editor-foot">
          <UIcon name="i-lucide-info" /><span
            >Use <strong>Add field</strong> for addresses, birthdays, websites, social profiles, related
            people, groups and your own custom fields. Fields this editor does not show are kept as they
            are.</span
          >
        </p>
        <p
          v-if="problem && !loading && shownName !== 'New contact'"
          class="contact-editor-problem"
          role="alert"
        >
          {{ problem }}
        </p>
        <button type="submit" hidden />
      </form>
    </template>
    <template #footer>
      <div class="dialog-actions">
        <UDropdownMenu :items="addMenu" :content="{ align: 'start', side: 'top' }">
          <UButton icon="i-lucide-plus" variant="ghost" color="neutral" :disabled="loading"
            >Add field</UButton
          >
        </UDropdownMenu>
        <span class="dialog-actions-spacer" />
        <UButton variant="ghost" color="neutral" :disabled="busy" @click="open = false">Cancel</UButton>
        <UButton
          icon="i-lucide-check"
          :loading="busy"
          :disabled="!!problem"
          :title="problem || undefined"
          @click="submit"
          >{{ isNew ? 'Create' : 'Save' }}</UButton
        >
      </div>
    </template>
  </PostroomModal>
</template>

<style>
.contact-editor-panel {
  width: min(820px, calc(100vw - 24px));
  max-width: 820px;
  container-type: inline-size;
}

.contact-editor-heading > .iconify {
  --cal-h: 160;
}

.contact-editor-loading {
  display: grid;
  gap: 10px;
}

.contact-editor {
  display: grid;
  gap: 14px;
}

.contact-editor-identity {
  display: flex;
  gap: 22px;
  align-items: flex-start;
  padding: 4px 0 18px;
  border-bottom: 1px solid var(--line);
}

.contact-editor-photo-wrap {
  display: grid;
  gap: 4px;
  justify-items: center;
}

.contact-editor-photo {
  --photo: 96px;

  position: relative;
  width: var(--photo);
  height: var(--photo);
  overflow: hidden;
  font-size: calc(var(--photo) / 3);
  cursor: pointer;
  border-radius: 32px;
  box-shadow: 0 16px 36px -16px oklch(30% 0.1 var(--avatar-h) / 80%);
}

.contact-editor-photo img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.contact-editor-photo-hint {
  position: absolute;
  inset: auto 0 0;
  display: grid;
  place-items: center;
  height: 30px;
  font-size: var(--text-lead);
  color: white;
  background: rgb(0 0 0 / 45%);
  opacity: 0;
  transition: opacity var(--duration-fast);
}

.contact-editor-photo:hover .contact-editor-photo-hint,
.contact-editor-photo:focus-visible .contact-editor-photo-hint {
  opacity: 1;
}

.contact-editor-names {
  display: grid;
  flex: 1;
  gap: 8px;
  min-width: 0;
}

.contact-editor-pair {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.contact-editor-triple {
  display: grid;
  grid-template-columns: 1fr 2fr 1fr;
  gap: 8px;
}

.contact-editor-hint {
  padding: 0 6px;
  font-size: var(--text-label);
  color: var(--muted);
}

.contact-editor-name-tools {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
}

.contact-editor-book {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: var(--text-small);
  color: var(--muted);
}

.contact-editor-section {
  display: grid;
  gap: 8px;
  padding: 4px 0 14px;
  border-bottom: 1px solid var(--line);
}

.contact-editor-section h3 {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: var(--text-label);
  font-weight: 650;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.07em;
}

.contact-editor-section h3 .iconify {
  color: oklch(70% 0.13 var(--avatar-h));
}

.contact-editor-row {
  display: grid;
  grid-template-columns: 150px minmax(0, 1fr) auto;
  gap: 8px;
  align-items: start;
}

.contact-editor-tag > * {
  width: 100%;
}

.contact-editor-static {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  min-height: 32px;
  font-size: var(--text-small);
  color: var(--muted);
}

.contact-editor-value > * {
  width: 100%;
}

.contact-editor-address {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}

.contact-editor-address .span-2 {
  grid-column: 1 / -1;
}

.contact-editor-note {
  width: 100%;
  min-height: 110px;
}

.contact-editor-tools {
  display: flex;
  gap: 2px;
}

.contact-editor-pref {
  color: oklch(80% 0.15 85deg);
}

.contact-editor-foot {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  font-size: var(--text-meta);
  line-height: 1.5;
  color: var(--muted);
}

.contact-editor-foot .iconify {
  flex-shrink: 0;
  margin-top: 2px;
}

.contact-editor-problem {
  font-size: var(--text-small);
  color: var(--ui-error);
}

@container (width <= 640px) {
  .contact-editor-panel .cal-dialog-header {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 8px;
  }

  .contact-editor-panel .cal-dialog-heading-wrap {
    grid-area: 1 / 1;
  }

  .contact-editor-panel .cal-dialog-header > button {
    grid-area: 1 / 2;
  }

  .contact-editor-identity {
    flex-direction: column;
    align-items: center;
  }

  .contact-editor-names {
    width: 100%;
  }

  .contact-editor-row {
    grid-template-columns: minmax(0, 1fr) auto;
  }

  .contact-editor-tag {
    grid-column: 1 / -1;
  }
}

/* The editor's fields share the soft fill of the other dialogs. */
.contact-editor :is(input, textarea, button[role='combobox'])[data-slot='base'] {
  background: var(--subtle);
}
</style>
