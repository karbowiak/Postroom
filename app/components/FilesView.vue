<script setup lang="ts">
import type { MailFile } from '~/types/api'
import { useStatusQuery } from '~/composables/useAccountQuery'
import { mailFilePageSize, useMailFiles, type MailFileFilters } from '~/composables/useMailFiles'
import {
  mailFileKindIcons,
  mailFileKindLabels,
  mailFileKinds,
  mailFilePreview,
  type MailFileKind,
} from '../../shared/mail-files'
import { attachmentUrl, formatFileSize } from '~/utils/files'
import { mailListDate, mailSender } from '~/utils/mail-presentation'
import { mailMessagePath } from '~/utils/workspace-routes'
import type { PreviewFile } from './AttachmentPreview.vue'

const { filters, files, update, filtered, clear } = useMailFiles()
const status = useStatusQuery().data
const now = useMailClock()
const page = computed(() => files.data.value)
const accounts = computed(() => status.value?.mail.accounts || [])

// Select items cannot use an empty value, so "any" gets its own sentinel.
const any = 'any'
function choice<K extends 'kind' | 'folder' | 'direction'>(key: K) {
  return computed({
    get: () => filters.value[key] || any,
    set: value => void update({ [key]: value === any ? undefined : value } as Partial<MailFileFilters>),
  })
}
const kindChoice = choice('kind')
const folderChoice = choice('folder')
const directionChoice = choice('direction')
const accountChoice = computed({
  get: () => (filters.value.account ? String(filters.value.account) : any),
  set: value => void update({ account: value === any ? undefined : Number(value) }),
})
const sortChoice = computed({
  get: () => filters.value.sort,
  set: value => void update({ sort: value }),
})
const kindItems = [
  { label: 'All files', value: any },
  ...mailFileKinds.map(kind => ({ label: mailFileKindLabels[kind], value: kind })),
]
const folderItems = [
  { label: 'All folders', value: any },
  { label: 'Inbox', value: 'inbox' },
  { label: 'Sent', value: 'sent' },
  { label: 'Archive', value: 'archive' },
  { label: 'Other folders', value: 'other' },
  { label: 'Deleted', value: 'trash' },
]
const directionItems = [
  { label: 'Sent and received', value: any },
  { label: 'Received', value: 'received' },
  { label: 'Sent', value: 'sent' },
]
const accountItems = computed(() => [
  { label: 'All mail accounts', value: any },
  ...accounts.value.map(account => ({ label: account.label, value: String(account.id) })),
])
const sortItems = [
  { label: 'Newest first', value: 'newest' },
  { label: 'Oldest first', value: 'oldest' },
  { label: 'Name A–Z', value: 'name' },
  { label: 'Name Z–A', value: 'name-desc' },
  { label: 'Largest first', value: 'largest' },
  { label: 'Smallest first', value: 'smallest' },
]

// Typed filters wait for a pause before they change the address.
const name = ref(filters.value.q)
const person = ref(filters.value.person)
watch(
  () => [filters.value.q, filters.value.person] as const,
  ([q, who]) => {
    if (q.trim() !== name.value.trim()) name.value = q
    if (who.trim() !== person.value.trim()) person.value = who
  },
)
let typing: ReturnType<typeof setTimeout> | undefined
watch([name, person], ([q, who]) => {
  clearTimeout(typing)
  if (q.trim() === filters.value.q && who.trim() === filters.value.person) return
  typing = setTimeout(() => void update({ q, person: who }), 300)
})
onBeforeUnmount(() => clearTimeout(typing))

// Phones fold the filters away; wider panes always show them (see the container query below).
const filtersOpen = ref(false)
const activeFilters = computed(
  () =>
    [
      filters.value.folder,
      filters.value.direction,
      filters.value.account,
      filters.value.person,
      filters.value.after,
      filters.value.before,
      filters.value.sort !== 'newest',
    ].filter(Boolean).length,
)
const heading = computed(() => (filters.value.kind ? mailFileKindLabels[filters.value.kind] : 'All files'))
const countText = computed(() => {
  if (!page.value) return files.isPending.value ? 'Loading…' : ''
  const total = page.value.total
  return `${total.toLocaleString('en-GB')} ${total === 1 ? 'file' : 'files'}`
})
function accountLabel(id: number | null) {
  return accounts.value.length > 1 ? accounts.value.find(account => account.id === id)?.label : undefined
}
function personLabel(file: MailFile) {
  if (!file.sent) return `From ${mailSender(file.sender).name}`
  const [first, ...others] = file.recipients.split(',').filter(part => part.trim())
  if (!first) return 'Sent'
  return `To ${mailSender(first).name}${others.length ? ` +${others.length}` : ''}`
}
function folderLabel(file: MailFile) {
  return file.folder.toUpperCase() === 'INBOX' ? 'Inbox' : file.folder
}

const previewing = ref<PreviewFile | null>(null)
const previewOpen = ref(false)
function preview(file: MailFile) {
  previewing.value = file
  previewOpen.value = true
}
function kindIcon(kind: MailFileKind) {
  return mailFileKindIcons[kind]
}
</script>

<template>
  <div class="pane-view">
    <aside class="side-nav" aria-label="File types">
      <div class="side-nav-heading">
        <h2>Files</h2>
        <span>Attachments in your mail</span>
      </div>
      <button
        :class="['side-nav-item', 'tone-emerald', { active: !filters.kind }]"
        :aria-current="!filters.kind ? 'page' : undefined"
        @click="update({ kind: undefined })"
      >
        <UIcon name="i-lucide-files" />
        <span class="side-nav-name">All files</span>
      </button>
      <button
        v-for="kind in mailFileKinds"
        :key="kind"
        :class="['side-nav-item', 'tone-sky', { active: filters.kind === kind }]"
        :aria-current="filters.kind === kind ? 'page' : undefined"
        @click="update({ kind })"
      >
        <UIcon :name="kindIcon(kind)" />
        <span class="side-nav-name">{{ mailFileKindLabels[kind] }}</span>
      </button>
    </aside>

    <div class="pane-layout files-panes">
      <section class="pane files-pane" aria-label="Files">
        <header class="pane-header">
          <div class="pane-title">
            <h1>{{ heading }}</h1>
            <UButton
              v-if="filtered"
              icon="i-lucide-filter-x"
              size="sm"
              variant="ghost"
              color="neutral"
              @click="clear()"
              >Clear filters</UButton
            >
          </div>
          <div class="pane-subline">
            <span role="status">{{ countText }}</span>
          </div>
          <USelect v-model="kindChoice" :items="kindItems" aria-label="File type" class="mobile-only" />
          <UInput
            v-model="name"
            icon="i-lucide-search"
            placeholder="Search by file name"
            aria-label="Search by file name"
            class="w-full"
          >
            <template v-if="name" #trailing>
              <UButton
                icon="i-lucide-x"
                variant="link"
                color="neutral"
                size="xs"
                aria-label="Clear file name search"
                @click="name = ''"
              />
            </template>
          </UInput>
          <UButton
            class="files-filter-toggle"
            icon="i-lucide-sliders-horizontal"
            variant="soft"
            color="neutral"
            :aria-expanded="filtersOpen"
            aria-controls="files-filters"
            @click="filtersOpen = !filtersOpen"
            >{{ activeFilters ? `Filters and sort (${activeFilters})` : 'Filters and sort' }}</UButton
          >
          <div id="files-filters" :class="['files-filters', { open: filtersOpen }]">
            <USelect v-model="folderChoice" :items="folderItems" aria-label="Folder" />
            <USelect v-model="directionChoice" :items="directionItems" aria-label="Sent or received" />
            <USelect
              v-if="accounts.length > 1"
              v-model="accountChoice"
              :items="accountItems"
              aria-label="Mail account"
            />
            <UInput
              v-model="person"
              icon="i-lucide-user-round"
              placeholder="From or to"
              aria-label="Person"
            />
            <UInput
              :model-value="filters.after"
              type="date"
              aria-label="Received on or after"
              title="On or after"
              :ui="{ base: 'ps-16' }"
              @update:model-value="value => update({ after: String(value || '') })"
              ><template #leading><span class="files-date-label">After</span></template></UInput
            >
            <UInput
              :model-value="filters.before"
              type="date"
              aria-label="Received on or before"
              title="On or before"
              :ui="{ base: 'ps-16' }"
              @update:model-value="value => update({ before: String(value || '') })"
              ><template #leading><span class="files-date-label">Before</span></template></UInput
            >
            <USelect v-model="sortChoice" :items="sortItems" aria-label="Sort" />
          </div>
          <UAlert v-if="files.error.value" color="error" variant="soft" description="Could not load files." />
        </header>

        <div class="pane-scroll files-scroll">
          <div v-if="!page && files.isPending.value" class="files-loading">
            <USkeleton v-for="n in 8" :key="n" class="h-12 w-full" />
          </div>
          <div v-else-if="!page?.files.length" class="pane-empty">
            <UIcon mode="svg" :name="filtered ? 'i-lucide-search-x' : 'i-lucide-paperclip'" />
            <h2>{{ filtered ? 'No files match these filters' : 'No files yet' }}</h2>
            <p>
              {{
                filtered
                  ? 'Try another name, type, folder or date.'
                  : 'Attachments appear here once your mail has synchronized. Junk is never listed.'
              }}
            </p>
          </div>
          <ul v-else class="files-list">
            <li v-for="file in page.files" :key="`${file.messageId}:${file.index}`" class="list-row file-row">
              <span class="file-icon" :data-kind="file.kind" aria-hidden="true"
                ><UIcon :name="kindIcon(file.kind)"
              /></span>
              <span class="file-copy">
                <button
                  v-if="mailFilePreview(file.contentType, file.filename)"
                  class="file-name"
                  :title="`Preview ${file.filename}`"
                  @click="preview(file)"
                >
                  {{ file.filename }}
                </button>
                <a
                  v-else
                  class="file-name"
                  :href="attachmentUrl(file.messageId, file.index)"
                  :title="`Download ${file.filename}`"
                  >{{ file.filename }}</a
                >
                <NuxtLink :to="mailMessagePath(file.messageId)" class="file-subject">{{
                  file.subject || '(No subject)'
                }}</NuxtLink>
                <span class="file-meta">
                  <span>{{ personLabel(file) }}</span>
                  <span>{{ folderLabel(file) }}</span>
                  <span v-if="accountLabel(file.mailAccountId)">{{ accountLabel(file.mailAccountId) }}</span>
                  <span class="file-narrow">{{ mailListDate(file.date, now) }}</span>
                  <span class="file-narrow">{{ formatFileSize(file.size) }}</span>
                </span>
              </span>
              <time class="file-date" :datetime="file.date">{{ mailListDate(file.date, now) }}</time>
              <span class="file-size">{{ formatFileSize(file.size) }}</span>
              <span class="file-actions">
                <UButton
                  v-if="mailFilePreview(file.contentType, file.filename)"
                  class="file-action-secondary"
                  icon="i-lucide-eye"
                  variant="ghost"
                  color="neutral"
                  size="sm"
                  :aria-label="`Preview ${file.filename}`"
                  :title="`Preview ${file.filename}`"
                  @click="preview(file)"
                />
                <UButton
                  :href="attachmentUrl(file.messageId, file.index)"
                  icon="i-lucide-download"
                  variant="ghost"
                  color="neutral"
                  size="sm"
                  external
                  :aria-label="`Download ${file.filename}`"
                  :title="`Download ${file.filename}`"
                />
                <UButton
                  :to="mailMessagePath(file.messageId)"
                  class="file-action-secondary"
                  icon="i-lucide-mail-open"
                  variant="ghost"
                  color="neutral"
                  size="sm"
                  aria-label="Open message"
                  title="Open message"
                />
              </span>
            </li>
          </ul>
        </div>
        <ListPager
          v-if="page?.total && (filters.offset || page.total > mailFilePageSize)"
          :offset="filters.offset"
          :page-size="mailFilePageSize"
          :total="page.total"
          :has-next="filters.offset + mailFilePageSize < page.total"
          :disabled="files.isLoading.value"
          @previous="update({ offset: Math.max(0, filters.offset - mailFilePageSize) })"
          @next="update({ offset: filters.offset + mailFilePageSize })"
        />
      </section>
    </div>
    <AttachmentPreview v-model:open="previewOpen" :file="previewing" />
  </div>
</template>

<style>
.files-panes {
  grid-template-columns: minmax(0, 1fr);
}

.files-pane {
  container: files / inline-size;
}

.files-pane > .pane-header {
  grid-template-columns: minmax(0, 1fr);
}

.files-filter-toggle {
  display: none;
  justify-self: start;
}

.files-filters {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(170px, 100%), 1fr));
  gap: 8px;
}

.files-filters > * {
  min-width: 0;
}

.files-scroll {
  padding: 4px 6px 16px;
}

.files-loading {
  display: grid;
  gap: 8px;
  padding: 10px;
}

/* Rows share the list's columns, so dates and sizes line up when a file has no preview button. */
.files-list {
  display: grid;
  grid-template-columns: 34px minmax(0, 1fr) 90px 70px auto;
  gap: 2px 12px;
  padding: 0;
  margin: 0;
  list-style: none;
}

.file-row {
  display: grid;
  grid-template-columns: subgrid;
  grid-column: 1 / -1;
  align-items: center;
  padding: 8px 10px;
}

.file-icon {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  color: var(--accent);
  background: var(--active);
  border-radius: var(--radius-control);
}

.file-icon .iconify {
  width: 17px;
  height: 17px;
}

.file-copy {
  display: grid;
  gap: 1px;
  min-width: 0;
}

.file-name,
.file-subject,
.file-meta {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-name {
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--ui-text-highlighted);
  text-align: left;
  cursor: pointer;
}

.file-name:hover,
.file-subject:hover {
  text-decoration: underline;
  text-underline-offset: 3px;
}

.file-subject {
  font-size: 12px;
  color: var(--ui-text);
}

.file-meta {
  font-size: 11px;
  color: var(--muted);
}

.file-meta > span + span::before {
  margin: 0 5px;
  content: '·';
}

.file-date,
.file-size {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
  text-align: right;
  white-space: nowrap;
}

.files-date-label {
  font-size: 12px;
  color: var(--muted);
}

.file-actions {
  display: flex;
  gap: 2px;
  justify-content: flex-end;
}

.file-meta > .file-narrow {
  display: none;
}

@container files (width < 640px) {
  .files-list {
    grid-template-columns: 34px minmax(0, 1fr) auto;
    column-gap: 10px;
  }

  .file-row {
    padding: 8px 6px;
  }

  .file-date,
  .file-size {
    display: none;
  }

  .file-meta > .file-narrow {
    display: inline;
  }

  /* The date and size live in this line on narrow panes; let it wrap instead of cutting them off. */
  .file-meta {
    display: flex;
    flex-wrap: wrap;
  }

  .file-meta > span {
    white-space: nowrap;
  }
}

/* A file name is a text line, not a 44 px button; widen its hit area without moving the row. */
@media (pointer: coarse) {
  .file-name {
    padding-block: 8px;
    margin-block: -8px;
  }
}

@container files (width < 520px) {
  .files-filter-toggle {
    display: inline-flex;
  }

  .files-filters:not(.open) {
    display: none;
  }

  .files-filters {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .file-actions > .file-action-secondary {
    display: none;
  }
}
</style>
