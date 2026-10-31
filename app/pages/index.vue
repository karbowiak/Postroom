<script setup lang="ts">
definePageMeta({ path: '/:workspace(.*)*', key: 'workspace' })
if (!parseWorkspacePath(useRoute().path)) throw createError({ statusCode: 404, message: 'Page not found' })
const mailClock = useMailClock()
const { appearance } = useAppearance()
useAppearanceHead(appearance)
const {
  view,
  primaryNav,
  secondaryNav,
  status,
  statusError,
  tagData,
  refreshTags,
  search,
  folder,
  offset,
  mailTab,
  tagFilter,
  keywordFilter,
  mailTabs,
  loading,
  loadError,
  result,
  message,
  detail,
  selected,
  syncPending,
  bundles,
  tagTargets,
  suggesting,
  folders,
  tree,
  folderChoice,
  activeRun,
  latestDav,
  allSelected,
  title,
  collectionTitle,
  isIncomplete,
  load,
  read,
  closeMessage,
  chooseFolder,
  chooseBundle,
  chooseKeyword,
  showReview,
  toggle,
  toggleAll,
  clearSearch,
  tagsChanged,
  reviewTag,
  suggestTags,
  navigateSearch,
  readMore,
  sync,
  retry,
  logout,
  page,
  workspacePath,
  mailLiveLabel,
  mailLiveTitle,
  mailLiveHealthy,
} = await useWorkspace()
const activeMailbox = computed(() =>
  status.value?.mail.mailboxes.find((box: any) => box.path === folder.value),
)
const messageIndex = computed(
  () => result.value?.messages?.findIndex((row: any) => row.id === message.value?.id) ?? -1,
)
// Long plain-text bodies arrive in chunks; fetch the rest automatically, within a sensible bound.
// HTML mail renders in a script-less sandboxed frame, so keys pressed inside it never reach
// Postroom. Taking focus back on click breaks selecting and copying, so reclaim it only once
// the pointer leaves the email; shortcuts then work again without disturbing a selection.
const readerPane = useTemplateRef<HTMLElement>('readerPane')
function reclaimFocus(event: PointerEvent) {
  const frame = event.target as HTMLElement
  if (frame.classList?.contains('mail-html-frame') && document.activeElement === frame) {
    readerPane.value?.focus({ preventScroll: true })
  }
}
onMounted(() => document.addEventListener('pointerleave', reclaimFocus, true))
onBeforeUnmount(() => document.removeEventListener('pointerleave', reclaimFocus, true))
const chunkLimit = 8
let chunks = { id: 0, count: 0 }
watch(
  () => message.value?.nextOffset,
  offset => {
    const id = message.value?.id
    if (!offset || !id) return
    if (chunks.id !== id) chunks = { id, count: 0 }
    if (++chunks.count <= chunkLimit) void readMore()
  },
)
function adjacentMessage(direction: number) {
  const rows = result.value?.messages
  if (messageIndex.value < 0) {
    if (rows?.[0]) void read(rows[0].id)
    return
  }
  const row = rows?.[messageIndex.value + direction]
  if (row) void read(row.id)
}

const searchPanel = useTemplateRef<{ show: () => void }>('searchPanel')
const helpOpen = ref(false)
const inMail = () => view.value === 'mail'
const go = (path: string) => () => void navigateTo(path)
useHotkeys(
  bindShortcuts({
    'close-message': { handler: () => void closeMessage(), when: () => inMail() && !!message.value },
    'next-message': { handler: () => adjacentMessage(1), when: inMail },
    'next-message-arrow': { handler: () => adjacentMessage(1), when: inMail },
    'previous-message': { handler: () => adjacentMessage(-1), when: inMail },
    'previous-message-arrow': { handler: () => adjacentMessage(-1), when: inMail },
    inbox: { handler: go(mailFolderPath('INBOX')) },
    'all-mail': { handler: go(mailFolderPath('')) },
    calendar: { handler: go(workspacePath('calendar')) },
    contacts: { handler: go(workspacePath('contacts')) },
    settings: { handler: go(workspacePath('settings')) },
    search: { handler: () => searchPanel.value?.show() },
    help: { handler: () => (helpOpen.value = true) },
  }),
)
</script>

<template>
  <div class="app-shell">
    <header class="topbar">
      <div class="topbar-start">
        <NuxtLink to="/" class="brand"><span>Postroom</span></NuxtLink>
        <nav class="primary-nav" aria-label="Mail, calendar and contacts">
          <NuxtLink
            v-for="item in primaryNav"
            :key="item.id"
            :to="workspacePath(item.id)"
            :class="['nav-link', { active: view === item.id }]"
            :aria-current="view === item.id ? 'page' : undefined"
            ><UIcon :name="item.icon" />{{ item.label }}</NuxtLink
          >
        </nav>
      </div>
      <ArchiveSearch ref="searchPanel" :view="view" @navigate="navigateSearch" @help="helpOpen = true" />
      <nav class="secondary-nav" aria-label="Application">
        <NuxtLink
          v-for="item in secondaryNav"
          :key="item.id"
          :to="workspacePath(item.id)"
          :class="['nav-link', { active: view === item.id }]"
          :aria-current="view === item.id ? 'page' : undefined"
          ><UIcon :name="item.icon" /><span class="nav-label">{{ item.label }}</span></NuxtLink
        >
        <UColorModeButton />
        <UButton
          icon="i-lucide-log-out"
          aria-label="Sign out"
          variant="ghost"
          color="neutral"
          @click="logout"
        />
      </nav>
    </header>
    <ShortcutHelp v-model:open="helpOpen" />

    <div v-if="view === 'mail'" class="page-toolbar">
      <UCheckbox
        :model-value="allSelected"
        :disabled="loading || !result?.messages?.length"
        aria-label="Select all visible messages"
        @update:model-value="toggleAll"
      />
      <span v-if="selected.length" class="toolbar-label">{{ selected.length }} selected</span>
      <UButton v-if="selected.length === 1" variant="ghost" color="neutral" @click="read(selected[0]!)"
        >Read message</UButton
      >
      <MailTagMenu
        v-if="selected.length"
        :message-ids="tagTargets"
        :tags="tagData?.tags || []"
        @changed="tagsChanged"
      />
      <UButton
        v-if="selected.length"
        icon="i-lucide-sparkles"
        variant="ghost"
        color="neutral"
        :loading="suggesting"
        @click="suggestTags()"
        >Suggest tags</UButton
      >
      <UButton v-if="selected.length" variant="ghost" color="neutral" @click="selected = []"
        >Clear selection</UButton
      >
      <nav class="bundle-nav" aria-label="Mail bundles">
        <button
          v-for="tag in bundles"
          :key="tag.id"
          :class="['bundle-button', 'bundle-tag', `tag-${tag.color}`, { active: tagFilter === tag.id }]"
          :aria-current="tagFilter === tag.id ? 'page' : undefined"
          @click="chooseBundle(tag.id)"
        >
          {{ tag.name }}<span class="bundle-count">{{ tag.count.toLocaleString('en-GB') }}</span></button
        ><button :class="['bundle-button', { active: mailTab === 'review' }]" @click="showReview">
          <UIcon name="i-lucide-sparkles" />Review<span class="bundle-count">{{
            tagData?.classification.review || 0
          }}</span>
        </button>
      </nav>
      <span class="toolbar-spacer" />
      <span class="read-only-note" title="Local tags are editable; mail on the server is read only"
        ><UIcon name="i-lucide-lock-keyhole" />Read only</span
      >
      <UButton
        icon="i-lucide-refresh-cw"
        aria-label="Refresh mail results"
        variant="ghost"
        color="neutral"
        :loading="loading"
        @click="load()"
      />
    </div>

    <div :class="['workspace', { 'with-folders': view === 'mail', 'reading-message': !!message }]">
      <aside v-if="view === 'mail'" class="side-nav" aria-label="Mail folders">
        <div class="side-nav-heading">
          <h2>Mailboxes</h2>
          <span :title="status?.account.email">{{ status?.account.email }}</span>
        </div>
        <FolderTree
          :nodes="tree.filter(node => node.path.toLowerCase() === 'inbox')"
          :active="tagFilter || keywordFilter ? '' : folder"
          @select="chooseFolder"
        />
        <button
          :class="['side-nav-item', 'tone-blue', { active: !folder && !tagFilter && !keywordFilter }]"
          @click="chooseFolder('')"
        >
          <UIcon name="i-lucide-mails" /><span class="side-nav-name">All mail</span
          ><span class="side-nav-count">{{ status?.mail.messages.toLocaleString('en-GB') }}</span>
        </button>
        <p class="side-nav-section">Folders</p>
        <FolderTree
          :nodes="tree.filter(node => node.path.toLowerCase() !== 'inbox')"
          :active="tagFilter || keywordFilter ? '' : folder"
          @select="chooseFolder"
        />
        <details v-if="tagData?.serverKeywords.length" class="server-keyword-nav">
          <summary>Server keywords</summary>
          <button
            v-for="item in tagData.serverKeywords"
            :key="item.keyword"
            :class="['side-nav-item', { active: keywordFilter === item.keyword }]"
            @click="chooseKeyword(item.keyword)"
          >
            <UIcon name="i-lucide-tag" /><span class="side-nav-name">{{ item.keyword }}</span
            ><span class="side-nav-count">{{ item.count.toLocaleString('en-GB') }}</span>
          </button>
        </details>
        <p v-if="!status?.mail.mailboxes.length" class="side-nav-section">
          Folders appear after the first connection.
        </p>
      </aside>

      <main
        :class="['main-content', { 'has-panes': ['mail', 'calendar', 'contacts'].includes(view) }]"
        :aria-label="title"
        :data-mail-folder="view === 'mail' ? folder : undefined"
      >
        <UAlert
          v-if="statusError"
          color="error"
          variant="soft"
          title="Status unavailable"
          description="The server could not load current status. Refresh the page to retry."
        />
        <div v-if="view === 'mail'" class="pane-layout mail-panes">
          <section class="pane mail-list-pane" aria-label="Message list" :aria-busy="loading">
            <header class="pane-header">
              <div class="pane-title">
                <h1>{{ collectionTitle }}</h1>
                <UButton
                  icon="i-lucide-refresh-cw"
                  variant="ghost"
                  color="neutral"
                  size="xs"
                  aria-label="Refresh message list"
                  :loading="loading"
                  @click="load()"
                />
              </div>
              <div class="pane-subline">
                <span role="status"
                  >{{ loading ? 'Loading…' : `${result?.total?.toLocaleString('en-GB') ?? 0} messages`
                  }}<template v-if="!loading && mailTab === 'all' && !search && activeMailbox?.unread"
                    >, {{ activeMailbox.unread.toLocaleString('en-GB') }} unread</template
                  ></span
                ><span v-if="isIncomplete" class="indexing-note" title="Initial archive import is running"
                  ><UIcon name="i-lucide-loader-circle" class="animate-spin" />Indexing</span
                >
              </div>
              <USelect v-model="folderChoice" :items="folders" aria-label="Mail folder" class="mobile-only" />
              <div class="segmented" role="group" aria-label="Filter messages">
                <button
                  v-for="tab in mailTabs.filter(tab => tab.value !== 'review')"
                  :key="tab.value"
                  :class="{ active: mailTab === tab.value }"
                  :aria-pressed="mailTab === tab.value"
                  @click="mailTab = tab.value"
                >
                  {{ tab.label }}
                </button>
              </div>
              <button
                v-if="search"
                class="search-filter-chip"
                aria-label="Clear search filter"
                @click="clearSearch"
              >
                <UIcon name="i-lucide-search" /><span>{{ search }}</span
                ><UIcon name="i-lucide-x" />
              </button>
              <UAlert v-if="loadError" color="error" :description="loadError" />
              <UAlert
                v-for="warning in result?.warnings || []"
                :key="warning"
                color="warning"
                :description="warning"
              />
            </header>
            <div v-if="loading && !result" class="mail-list-loading" aria-label="Loading messages">
              <USkeleton v-for="n in 6" :key="n" class="h-16 w-full" />
            </div>
            <MailList
              v-else-if="result?.messages?.length"
              :rows="result.messages"
              :selected="selected"
              :current="message?.id"
              :reference-time="mailClock"
              @read="read"
              @toggle="toggle"
            />
            <div v-else-if="!loading && !loadError" class="pane-empty">
              <UIcon name="i-lucide-inbox" />
              <h2>{{ search ? 'No matches found' : 'No messages' }}</h2>
              <p class="muted">
                {{ search ? 'Try fewer words or another search mode.' : 'Try another folder or filter.' }}
              </p>
            </div>
            <div
              v-if="result?.messages?.length && (offset || result.nextOffset !== null)"
              class="pane-footer"
            >
              <UButton
                icon="i-lucide-chevron-left"
                aria-label="Previous messages"
                variant="ghost"
                color="neutral"
                :disabled="!offset || loading"
                @click="page(false)"
              /><span class="muted"
                >{{ offset + 1 }}–{{ Math.min(offset + 50, result.total) }} of
                {{ result.total.toLocaleString('en-GB') }}</span
              ><UButton
                icon="i-lucide-chevron-right"
                aria-label="Next messages"
                variant="ghost"
                color="neutral"
                :disabled="result.nextOffset === null || loading"
                @click="page(true)"
              />
            </div>
          </section>
          <section ref="readerPane" class="pane mail-reader-pane" tabindex="-1" aria-label="Message reader">
            <div v-if="message" class="pane-toolbar">
              <UButton
                class="reader-back"
                icon="i-lucide-chevron-left"
                variant="ghost"
                color="neutral"
                @click="closeMessage"
                >Back</UButton
              >
              <span class="reader-location" :title="message.folder"
                ><UIcon name="i-lucide-folder" />{{ message.folder }}</span
              >
              <span class="toolbar-spacer" />
              <MailTagMenu :message-ids="[message.id]" :tags="tagData?.tags || []" @changed="tagsChanged" />
              <UButton
                icon="i-lucide-sparkles"
                variant="ghost"
                color="neutral"
                :loading="suggesting"
                title="Suggest tags with AI"
                aria-label="Suggest tags for this message"
                @click="suggestTags([message.id])"
              />
              <span class="pane-toolbar-divider" />
              <UButton
                icon="i-lucide-chevron-up"
                variant="ghost"
                color="neutral"
                title="Previous message"
                aria-label="Previous message"
                :disabled="loading || messageIndex <= 0"
                @click="adjacentMessage(-1)"
              />
              <UButton
                icon="i-lucide-chevron-down"
                variant="ghost"
                color="neutral"
                title="Next message"
                aria-label="Next message"
                :disabled="loading || messageIndex < 0 || messageIndex >= (result?.messages?.length || 0) - 1"
                @click="adjacentMessage(1)"
              />
              <UButton
                class="reader-close"
                icon="i-lucide-x"
                variant="ghost"
                color="neutral"
                title="Close message"
                aria-label="Close message"
                @click="closeMessage"
              />
            </div>
            <article v-if="message" class="pane-scroll">
              <MailMessageHeader :message="message" @remove-tag="reviewTag($event, 'remove')" />
              <div class="reader-body-content">
                <section
                  v-if="message.tags.some((tag: any) => tag.state === 'suggested')"
                  class="suggestion-list"
                  aria-label="AI tag suggestions"
                >
                  <h2>Suggested tags</h2>
                  <div
                    v-for="tag in message.tags.filter((tag: any) => tag.state === 'suggested')"
                    :key="tag.id"
                    class="suggestion-row"
                  >
                    <div>
                      <span :class="['mail-tag', `tag-${tag.color}`]">{{ tag.name }}</span
                      ><span class="muted suggestion-score"
                        >Model score {{ Math.round(tag.score * 100) }}%</span
                      >
                      <p>{{ tag.reason }}</p>
                    </div>
                    <UButton variant="soft" size="sm" @click="reviewTag(tag.id, 'accept')">Accept</UButton
                    ><UButton variant="ghost" color="neutral" size="sm" @click="reviewTag(tag.id, 'reject')"
                      >Dismiss</UButton
                    >
                  </div>
                </section>
                <div v-if="message.attachments.length" class="attachments">
                  <UButton
                    v-for="file in message.attachments"
                    :key="file.index"
                    :href="`/api/mail/${message.id}/attachments/${file.index}`"
                    icon="i-lucide-paperclip"
                    variant="soft"
                    color="neutral"
                    external
                    >{{ file.filename }}
                    <span class="muted">{{ Math.ceil(file.size / 1024) }} KB</span></UButton
                  >
                </div>
                <MailHtmlView :key="message.id" :message-id="message.id" :text="message.text" />
              </div>
            </article>

            <div v-if="!message" class="pane-empty">
              <UIcon name="i-lucide-mail-open" />
              <h2>{{ loading ? 'Loading message…' : 'Select a message' }}</h2>
              <p class="muted">Choose a message from the list to read it here.</p>
            </div>
          </section>
        </div>
        <CalendarView v-else-if="view === 'calendar'" :detail="detail" :search="search" />
        <ContactsView v-else-if="view === 'contacts'" :detail="detail" :search="search" />

        <ConnectView v-else-if="view === 'mcp'" :url="status?.mcp.url" :ready="!statusError" />
        <ActivityView
          v-else-if="view === 'activity'"
          :status="status"
          :syncing="syncPending"
          @retry="retry"
          @sync="sync"
        />
        <SettingsView
          v-else-if="view === 'settings'"
          :status="status"
          @sign-out="logout"
          @tags-changed="refreshTags"
        />
      </main>
    </div>

    <footer class="statusbar" aria-label="Index and connection status">
      <span
        :class="[
          'status-item',
          {
            'status-error': status?.mail.live.state === 'error' || status?.mail.live.state === 'disconnected',
            'status-busy': !mailLiveHealthy,
          },
        ]"
        :title="mailLiveTitle"
        ><span class="status-dot" />{{ mailLiveLabel }}</span
      >
      <span
        :class="[
          'status-item',
          { 'status-error': latestDav?.status === 'error', 'status-busy': latestDav?.status === 'running' },
        ]"
        ><span class="status-dot" />Nextcloud
        {{
          latestDav?.status === 'error'
            ? 'error'
            : latestDav?.status === 'running'
              ? 'syncing'
              : latestDav?.status === 'success'
                ? 'synced'
                : !status?.nextcloud.configured
                  ? 'not connected'
                  : 'waiting'
        }}</span
      >
      <span class="status-item"
        ><UIcon
          :name="activeRun ? 'i-lucide-refresh-cw' : 'i-lucide-database'"
          :class="{ 'animate-spin': activeRun }"
        />{{ status?.mail.messages.toLocaleString('en-GB') || 0 }} /
        {{ status?.mail.remoteMessages.toLocaleString('en-GB') || 0 }} mails</span
      >
      <NuxtLink to="/activity" class="status-item"
        ><UIcon name="i-lucide-brain-circuit" />{{
          status?.embeddings.queue.done.toLocaleString('en-GB') || 0
        }}
        embedded ·
        {{
          (
            (status?.embeddings.queue.queued || 0) +
            (status?.embeddings.queue.running || 0) +
            (status?.embeddings.queue.retry || 0)
          ).toLocaleString('en-GB')
        }}
        queued<template v-if="status?.embeddings.queue.failed">
          · {{ status.embeddings.queue.failed }} failed</template
        ></NuxtLink
      >
      <span class="status-item"><span class="status-dot" />MCP ready</span>
    </footer>
  </div>
</template>

<style src="~/assets/mail.css"></style>
