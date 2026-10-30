<script setup lang="ts">
definePageMeta({ path: '/:workspace(.*)*', key: 'workspace' })
if (!parseWorkspacePath(useRoute().path)) throw createError({ statusCode: 404, message: 'Page not found' })
const mailClock = useMailClock()
const {
  route,
  router,
  view,
  primaryNav,
  secondaryNav,
  status,
  refreshStatus,
  statusError,
  tagData,
  refreshTags,
  search,
  folder,
  mode,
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
  start,
  end,
  syncPending,
  toolNames,
  bundles,
  activeTag,
  tagTargets,
  suggesting,
  folders,
  tree,
  inbox,
  otherFolders,
  folderChoice,
  activeRun,
  latestMail,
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
  copyUrl,
  page,
  initials,
  avatarHue,
  folderLook,
  preview,
  date,
  time,
  workspacePath,
  live,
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
function adjacentMessage(direction: number) {
  const row = result.value?.messages?.[messageIndex.value + direction]
  if (messageIndex.value >= 0 && row) void read(row.id)
}
</script>

<template>
  <div :class="['app-shell', { 'mail-shell': view === 'mail' }]">
    <header class="topbar">
      <NuxtLink to="/" class="brand"><UIcon name="i-lucide-mail" /><span>Postroom</span></NuxtLink>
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
      <ArchiveSearch :view="view" @navigate="navigateSearch" />
      <nav class="secondary-nav" aria-label="Application">
        <NuxtLink
          v-for="item in secondaryNav"
          :key="item.id"
          :to="workspacePath(item.id)"
          :class="['nav-link', { active: view === item.id }]"
          :aria-current="view === item.id ? 'page' : undefined"
          ><UIcon :name="item.icon" /><span>{{ item.label }}</span></NuxtLink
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

    <div class="page-toolbar">
      <template v-if="view === 'mail'">
        <UCheckbox
          :model-value="allSelected"
          :disabled="loading || !result?.messages?.length"
          aria-label="Select all visible messages"
          @update:model-value="toggleAll"
        />
        <span v-if="selected.length" class="toolbar-label">{{ selected.length }} selected</span>
        <span v-else class="toolbar-label">{{ collectionTitle }}</span>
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
        <span class="mail-read-only" title="Local tags are editable; mail on the server is read only"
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
      </template>
      <template v-else-if="view === 'calendar'">
        <span class="toolbar-label">Calendar</span>
        <span class="toolbar-spacer" /><UBadge variant="subtle" color="neutral">Read only</UBadge>
      </template>
      <template v-else>
        <span class="toolbar-label">{{ title }}</span
        ><span class="toolbar-spacer" />
        <UBadge v-if="view === 'contacts'" variant="subtle" color="neutral">Read only</UBadge>
        <UButton v-if="view === 'mcp'" icon="i-lucide-copy" variant="soft" @click="copyUrl"
          >Copy endpoint</UButton
        >
        <UButton
          v-if="view === 'activity'"
          icon="i-lucide-refresh-cw"
          variant="ghost"
          color="neutral"
          @click="refreshStatus()"
          >Refresh activity</UButton
        >
      </template>
    </div>

    <div :class="['workspace', { 'with-folders': view === 'mail', 'reading-message': !!message }]">
      <aside v-if="view === 'mail'" class="folder-sidebar" aria-label="Mail folders">
        <div class="mailbox-heading">
          <h2>Mailboxes</h2>
          <span :title="status?.account.email">{{ status?.account.email }}</span>
        </div>
        <FolderTree
          :nodes="tree.filter(node => node.path.toLowerCase() === 'inbox')"
          :active="tagFilter || keywordFilter ? '' : folder"
          @select="chooseFolder"
        />
        <button
          :class="['folder-link', 'tone-blue', { active: !folder && !tagFilter && !keywordFilter }]"
          @click="chooseFolder('')"
        >
          <UIcon name="i-lucide-mails" /><span>All mail</span
          ><span class="folder-count">{{ status?.mail.messages.toLocaleString('en-GB') }}</span>
        </button>
        <div class="folder-divider" />
        <p class="sidebar-section-label">Folders</p>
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
            :class="['folder-link', { active: keywordFilter === item.keyword }]"
            @click="chooseKeyword(item.keyword)"
          >
            <UIcon name="i-lucide-tag" /><span class="folder-name">{{ item.keyword }}</span
            ><span class="folder-count">{{ item.count.toLocaleString('en-GB') }}</span>
          </button>
        </details>
        <p v-if="!status?.mail.mailboxes.length" class="empty-folder muted">
          Folders appear after the first connection.
        </p>
        <div class="sidebar-foot">
          <UIcon name="i-lucide-hard-drive" /><span
            >Local mail archive<small>Synced with your accounts</small></span
          >
        </div>
      </aside>

      <main class="main-content" :aria-label="title" :data-mail-folder="view === 'mail' ? folder : undefined">
        <UAlert
          v-if="statusError"
          color="error"
          variant="soft"
          title="Status unavailable"
          description="The server could not load current status. Refresh the page to retry."
        />
        <div v-if="view === 'mail'" class="mail-panes">
          <section class="mail-list-pane" aria-label="Message list" :aria-busy="loading">
            <div class="mail-pane-controls">
              <div class="mail-list-heading">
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
              <div class="mail-count-line">
                <span role="status"
                  >{{ loading ? 'Loading…' : `${result?.total?.toLocaleString('en-GB') ?? 0} messages`
                  }}<template v-if="!loading && mailTab === 'all' && !search && activeMailbox?.unread"
                    >, {{ activeMailbox.unread.toLocaleString('en-GB') }} unread</template
                  ></span
                ><span v-if="isIncomplete" class="indexing-note" title="Initial archive import is running"
                  ><UIcon name="i-lucide-loader-circle" class="animate-spin" />Indexing</span
                >
              </div>
              <USelect
                v-model="folderChoice"
                :items="folders"
                aria-label="Mail folder"
                class="mobile-folders"
              />
              <div class="mail-filter-tabs" role="group" aria-label="Filter messages">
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
            </div>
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
            <div v-else-if="!loading && !loadError" class="mail-empty-list">
              <UIcon name="i-lucide-inbox" />
              <h2>{{ search ? 'No matches found' : 'No messages' }}</h2>
              <p class="muted">
                {{ search ? 'Try fewer words or another search mode.' : 'Try another folder or filter.' }}
              </p>
            </div>
            <div
              v-if="result?.messages?.length && (offset || result.nextOffset !== null)"
              class="pagination mail-pagination"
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
          <section class="mail-reader-pane" aria-label="Message reader">
            <div v-if="message" class="reader-toolbar">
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
              <span class="reader-toolbar-divider" />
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
            <article v-if="message" class="message-reader">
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
                <MailHtmlView :key="message.id" :message-id="message.id" :text="message.text" /><UButton
                  v-if="message.nextOffset"
                  variant="soft"
                  @click="readMore"
                  >Load remaining message text</UButton
                >
                <details v-if="message.history.length" class="annotation-history">
                  <summary>Tag history</summary>
                  <ol>
                    <li v-for="(event, index) in message.history" :key="index">
                      <strong>{{ event.tag_name }}</strong> · {{ event.state }} ·
                      {{ event.source === 'manual' ? 'You' : event.model }}
                      <time class="muted">{{ time(new Date(event.created_at).toISOString()) }}</time>
                      <p v-if="event.reason" class="muted">{{ event.reason }}</p>
                    </li>
                  </ol>
                </details>
              </div>
            </article>

            <div v-if="!message" class="reader-placeholder">
              <UIcon name="i-lucide-mail-open" />
              <h1>{{ loading ? 'Loading message…' : 'Select a message' }}</h1>
              <p class="muted">Choose a message from the list to read it here.</p>
            </div>
          </section>
        </div>
        <CalendarView v-else-if="view === 'calendar'" :detail="detail" :search="search" />
        <ContactsView v-else-if="view === 'contacts'" :detail="detail" :search="search" />

        <section v-else-if="view === 'mcp'" class="settings-content">
          <h1>Connect your assistant.</h1>
          <p class="muted">Search mail, calendars and contacts through one authenticated MCP endpoint.</p>
          <UFormField label="MCP endpoint"
            ><UInput :model-value="status?.mcp.url" readonly class="w-full" size="xl"
          /></UFormField>
          <UAlert
            v-if="status?.mcp.url.startsWith('http:')"
            color="warning"
            variant="soft"
            title="Local connection"
            description="Local MCP clients can connect now. ChatGPT web needs an accessible HTTPS URL; configure PUBLIC_URL before linking OAuth."
          />
          <dl class="config-list">
            <dt>Transport</dt>
            <dd>Streamable HTTP</dd>
            <dt>Authentication</dt>
            <dd>OAuth 2.0 with PKCE</dd>
            <dt>Access</dt>
            <dd>Read only · mail, calendar and contacts</dd>
            <dt>Local clients</dt>
            <dd>Account-specific personal token</dd>
          </dl>
          <PersonalToken />
          <h2>Available tools</h2>
          <div class="tool-list">
            <code v-for="tool in toolNames" :key="tool">{{ tool }}</code>
          </div>
          <p class="muted">
            In ChatGPT, add a custom MCP server using the HTTPS endpoint and choose OAuth. Sign in with your
            mail account and allow read access. Tags and server keywords are searchable through mail_search
            and mail_tags.
          </p>
        </section>

        <section v-else-if="view === 'activity'" class="activity-content">
          <h1>Sync activity</h1>
          <p class="muted">Recent background runs, updated live as work completes.</p>
          <div class="activity-list">
            <article v-for="run in status?.runs" :key="run.id" class="activity-row">
              <UIcon
                :name="
                  run.status === 'running'
                    ? 'i-lucide-loader-circle'
                    : run.status === 'success'
                      ? 'i-lucide-circle-check'
                      : 'i-lucide-circle-alert'
                "
                :class="{
                  'animate-spin': run.status === 'running',
                  'success-text': run.status === 'success',
                }"
              />
              <div>
                <h2>
                  {{ run.source === 'mail' ? 'Mail' : 'Nextcloud' }}
                  <UBadge
                    :color="
                      run.status === 'error' ? 'error' : run.status === 'success' ? 'success' : 'neutral'
                    "
                    variant="subtle"
                    >{{ run.status }}</UBadge
                  >
                </h2>
                <p>
                  {{ run.processed.toLocaleString('en-GB') }} objects processed<template v-if="run.detail">
                    · {{ run.detail }}</template
                  >
                </p>
                <p v-if="run.error" class="error-text">{{ run.error }}</p>
              </div>
              <time>{{ time(run.started_at) }}</time>
            </article>
          </div>
          <UAlert
            v-if="!status?.runs.length"
            variant="soft"
            title="No synchronization runs yet"
            description="Use Sync now to start the first run."
          />
          <h2 class="section-heading">Embedding queue</h2>
          <dl class="queue-states">
            <template v-for="(count, state) in status?.embeddings.queue" :key="state"
              ><dt>{{ state }}</dt>
              <dd>{{ count.toLocaleString('en-GB') }}</dd></template
            >
          </dl>
          <UButton v-if="status?.embeddings.queue.failed" variant="soft" @click="retry"
            >Retry failed jobs</UButton
          >
        </section>

        <section v-else-if="view === 'settings'" class="settings-content">
          <h1>Settings</h1>
          <p class="muted">Connections, AI and preferences for {{ status?.account.email }}.</p>
          <SettingsSections>
            <template #connections><ConnectionSettings /><MailPrivacySettings /></template>
            <template #ai><AISettings /><EmbeddingSettings /></template>
            <template #tags><TagSettings @changed="refreshTags" /></template>
            <template #general>
              <h2>Local index</h2>
              <dl class="config-list">
                <dt>Database</dt>
                <dd>SQLite · FTS5 + sqlite-vec</dd>
                <dt>Embedding runtime</dt>
                <dd>Ollama · local inference</dd>
                <dt>Model</dt>
                <dd>{{ status?.embeddings.model }}</dd>
                <dt>Dimensions</dt>
                <dd>{{ status?.embeddings.dimensions }}</dd>
                <dt>Mail sync</dt>
                <dd>{{ status?.schedules.mail }}</dd>
                <dt>Nextcloud sync</dt>
                <dd>{{ status?.schedules.nextcloud }}</dd>
                <dt>Embedding worker</dt>
                <dd>{{ status?.schedules.embeddings }}</dd>
              </dl>
              <UAlert v-if="status?.embeddings.error" color="error" :description="status.embeddings.error" />
              <h2>Appearance</h2>
              <div class="appearance-setting">
                <span>Use your preferred color mode</span><UColorModeSelect />
              </div>
              <h2>Session</h2>
              <UButton variant="soft" color="neutral" icon="i-lucide-log-out" @click="logout"
                >Sign out</UButton
              >
            </template>
          </SettingsSections>
        </section>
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
      <span class="status-item"><span class="status-dot" />MCP ready</span><span class="toolbar-spacer" />
      <UButton
        size="xs"
        icon="i-lucide-refresh-cw"
        variant="ghost"
        color="neutral"
        :loading="syncPending"
        @click="sync"
        >Sync now</UButton
      >
    </footer>
  </div>
</template>

<style src="~/assets/workspace.css"></style>
