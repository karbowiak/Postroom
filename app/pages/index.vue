<script setup lang="ts">
import type { MailActionKind, MailActionResult } from '../../shared/mail'
import { mailUndoFailed } from '../../shared/mail'
import type { MailShortcutKey } from '../../shared/mail-shortcuts'
import { mailActionFeedback } from '~/utils/mail-action-feedback'
import { useCalendarHues } from '../composables/useCalendarHues'
import type { FolderSource } from '~/utils/folders'
import type { FolderDialogMode } from '~/components/FolderDialog.vue'
import '~/assets/responsive.css'
import { requestErrorMessage } from '~/utils/request-error'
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
  refreshAnnotations,
  captureReader,
  reconcileMailAction,
  refreshStatus,
  search,
  folder,
  collection,
  queue,
  offset,
  mailTab,
  tagFilter,
  keywordFilter,
  mailTabs,
  loading,
  loadError,
  result,
  message,
  calendarDetail,
  contactDetail,
  selected,
  syncPending,
  bundles,
  tagTargets,
  moveTargets,
  mailAccount,
  mailAccounts,
  folderChoice,
  folderOptions,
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
  chooseCollection,
  chooseQueue,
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
  logout,
  page,
  workspacePath,
  mailLiveLabel,
  mailLiveTitle,
  mailLiveHealthy,
} = await useWorkspace()
const toast = useToast()
const { data: mailPreferences, refresh: refreshMailPreferences } = await useFetch('/api/settings/mail')
const actionBusy = ref(false)
const composeBusy = ref(false)
const composerOpen = ref(false)
const composerComponent = useTemplateRef<{
  create: (mode: 'new' | 'reply' | 'reply-all' | 'forward', messageId?: number) => Promise<void>
}>('composerComponent')
const draftId = ref<string | null>(null)
const draftRefresh = ref(0)
const queueView = useTemplateRef<{ refresh: () => Promise<void> }>('queueView')
function refreshMail() {
  if (queue.value) void queueView.value?.refresh()
  else void load()
}
const inspectorOpen = ref(false)
const renderedId = ref<number | null>(null)
const readerActive = computed(
  () => view.value === 'mail' && !composerOpen.value && !inspectorOpen.value && !actionBusy.value,
)
const markDelay = computed(
  () => mailPreferences.value?.markReadDelay ?? (mailPreferences.value?.markReadDelay === null ? null : 3),
)
const autoRead = useAutoRead(message, renderedId, markDelay, readerActive, async id => {
  await mailAction('read', undefined, [id], false)
})
watch(
  () => view.value,
  value => {
    if (value === 'mail') void refreshMailPreferences()
  },
)
watch(
  () => message.value?.id,
  () => {
    renderedId.value = null
  },
)
async function mailAction(
  action: MailActionKind,
  destination?: string,
  ids = tagTargets.value,
  offerUndo = true,
  mailAccountId?: number,
) {
  if (!ids.length || actionBusy.value) return
  const reader = captureReader()
  const subject =
    ids.length === 1
      ? message.value?.id === ids[0]
        ? message.value?.subject
        : result.value?.messages?.find((row: { id: number; subject: string }) => row.id === ids[0])?.subject
      : undefined
  if (action === 'unread' && message.value && ids.includes(message.value.id)) {
    autoRead.suppress(message.value.id)
  }
  actionBusy.value = true
  try {
    const result = await $fetch<MailActionResult>('/api/mail/actions', {
      method: 'POST',
      body: { action, messageIds: ids, folder: destination, mailAccountId, requestId: crypto.randomUUID() },
      retry: 0,
    })
    if (result.changes.length) {
      try {
        await reconcileMailAction(result, reader)
      } catch {
        toast.add({
          title: 'Mail changed; the view needs a refresh',
          description: 'Refresh the list to see the latest state.',
          color: 'warning',
        })
      }
    }
    if (result.failures.length) {
      toast.add({
        title:
          result.state === 'uncertain'
            ? 'Server result needs reconciliation'
            : 'Some messages could not be changed',
        description: result.failures
          .map(f => f.error)
          .slice(0, 2)
          .join(' '),
        color: 'warning',
        duration: 10000,
      })
    }
    if (offerUndo && result.changes.length) {
      const feedback = mailActionFeedback(action, result, subject)
      const notification = toast.add({
        title: feedback.title,
        description: feedback.description,
        icon: feedback.icon,
        progress: false,
        duration: feedback.canUndo ? 12000 : 4000,
        actions: feedback.canUndo
          ? [
              {
                label: 'Undo',
                onClick: async () => {
                  try {
                    const undone = await $fetch(`/api/mail/actions/${result.id}/undo`, {
                      method: 'POST',
                      body: { requestId: crypto.randomUUID() },
                    })
                    await Promise.all([refreshAnnotations(), refreshStatus(), refreshTags()])
                    if (mailUndoFailed(undone)) {
                      throw new Error('Some changes could not be undone. See Activity.')
                    }
                    toast.remove(notification.id)
                    toast.add({
                      title: 'Action undone',
                      description: feedback.undoDescription,
                      icon: 'i-lucide-undo-2',
                      progress: false,
                    })
                  } catch (e) {
                    toast.add({
                      title: requestErrorMessage(e, 'Could not undo this action.', true),
                      color: 'error',
                    })
                  }
                },
              },
            ]
          : [],
      })
    }
  } catch (e) {
    toast.add({ title: requestErrorMessage(e, 'Mail action failed. Try again.'), color: 'error' })
    throw e
  } finally {
    actionBusy.value = false
  }
}
async function act(action: MailActionKind, destination?: string, mailAccountId?: number) {
  await mailAction(action, destination, undefined, true, mailAccountId).catch(() => {})
}
// ── Selection, right-click menus and drag and drop ────────────────────────
type MailRow = { id: number; flags: string[]; attachments?: unknown[] }
const rows = computed<MailRow[]>(() => result.value?.messages || [])
const junkPaths = computed<string[]>(
  () => status.value?.mail.collections?.find((group: { role: string }) => group.role === 'junk')?.paths || [],
)
const viewingJunk = computed(() => collection.value === 'junk' || junkPaths.value.includes(folder.value))
function pick(filter: (row: MailRow) => boolean) {
  return () => {
    selected.value = rows.value.filter(filter).map(row => row.id)
  }
}
const selectionItems = computed(() => [
  [
    { label: 'Select all', icon: 'i-lucide-check-check', kbds: ['meta', 'a'], onSelect: pick(() => true) },
    { label: 'Select none', icon: 'i-lucide-x', onSelect: pick(() => false) },
    {
      label: 'Invert selection',
      icon: 'i-lucide-flip-vertical-2',
      onSelect: pick(row => !selected.value.includes(row.id)),
    },
  ],
  [
    { label: 'Unread', icon: 'i-lucide-mail-plus', onSelect: pick(row => !row.flags.includes('\\Seen')) },
    { label: 'Read', icon: 'i-lucide-mail-open', onSelect: pick(row => row.flags.includes('\\Seen')) },
    { label: 'Flagged', icon: 'i-lucide-flag', onSelect: pick(row => row.flags.includes('\\Flagged')) },
    {
      label: 'With attachments',
      icon: 'i-lucide-paperclip',
      onSelect: pick(row => !!row.attachments?.length),
    },
  ],
])

/** Messages the open right-click menu applies to. */
const contextIds = ref<number[]>([])
/** Only message rows open the mail menu; right-clicks on gaps, headers and empty space keep the browser menu. */
function pickMessage(event: MouseEvent) {
  if ((event.target as HTMLElement).closest('.message-list-row')) return
  contextIds.value = []
  event.stopPropagation()
}
async function replyTo(id: number, mode: 'reply' | 'reply-all' | 'forward') {
  await read(id)
  await compose(mode)
}
const mailContextItems = computed(() => {
  const ids = contextIds.value
  if (!ids.length) return []
  const targets = rows.value.filter(row => ids.includes(row.id))
  const allSeen = targets.every(row => row.flags.includes('\\Seen'))
  const allFlagged = targets.every(row => row.flags.includes('\\Flagged'))
  const run = (kind: MailActionKind, destination?: string, mailAccountId?: number) => () =>
    void mailAction(kind, destination, ids, true, mailAccountId).catch(() => {})
  const first = ids[0]!
  return [
    ids.length === 1
      ? [
          { label: 'Open', icon: 'i-lucide-mail-open', onSelect: () => void read(first) },
          { label: 'Reply', icon: 'i-lucide-reply', onSelect: () => void replyTo(first, 'reply') },
          {
            label: 'Reply all',
            icon: 'i-lucide-reply-all',
            onSelect: () => void replyTo(first, 'reply-all'),
          },
          { label: 'Forward', icon: 'i-lucide-forward', onSelect: () => void replyTo(first, 'forward') },
        ]
      : [{ label: `${ids.length} messages`, type: 'label' as const }],
    [
      allSeen
        ? { label: 'Mark unread', icon: 'i-lucide-mail-plus', onSelect: run('unread') }
        : { label: 'Mark read', icon: 'i-lucide-mail-open', onSelect: run('read') },
      allFlagged
        ? { label: 'Remove flag', icon: 'i-lucide-flag-off', onSelect: run('unflag') }
        : { label: 'Flag', icon: 'i-lucide-flag', onSelect: run('flag') },
    ],
    [
      { label: 'Archive', icon: 'i-lucide-archive', onSelect: run('archive') },
      { label: 'Move to Trash', icon: 'i-lucide-trash-2', color: 'error' as const, onSelect: run('trash') },
      viewingJunk.value
        ? { label: 'Not junk', icon: 'i-lucide-shield-check', onSelect: run('not-junk') }
        : { label: 'Junk', icon: 'i-lucide-shield-alert', onSelect: run('junk') },
      {
        label: 'Move to',
        icon: 'i-lucide-folder-input',
        // With several accounts, a group per account: moving into another one copies mail across.
        children: moveTargets.value.map(target => [
          ...(target.label ? [{ type: 'label' as const, label: target.label }] : []),
          ...target.folders
            .filter(path => path !== folder.value || target.mailAccountId !== mailAccount.value)
            .map(path => ({
              label: path,
              icon: 'i-lucide-folder',
              onSelect: run('move', path, target.mailAccountId),
            })),
        ]),
      },
    ],
    [{ label: 'Suggest labels with AI', icon: 'i-lucide-sparkles', onSelect: () => void suggestTags(ids) }],
  ]
})

/** Dropping on Junk, Trash or Archive uses those actions; Inbox from Junk counts as "not junk". */
function dropMail(target: { path?: string; role?: string; mailAccountId?: number }, ids: number[]) {
  if (target.role === 'junk' || target.role === 'trash' || target.role === 'archive') {
    void mailAction(target.role, undefined, ids, true, target.mailAccountId).catch(() => {})
  } else if (target.path && (target.path !== folder.value || target.mailAccountId !== mailAccount.value)) {
    const notJunk = target.path.toLowerCase() === 'inbox' && viewingJunk.value
    void mailAction(
      notJunk ? 'not-junk' : 'move',
      notJunk ? undefined : target.path,
      ids,
      true,
      target.mailAccountId,
    ).catch(() => {})
  }
}

/** The folder a right-click landed on; right-clicks elsewhere in the sidebar keep the browser menu. */
const contextFolder = ref<{
  path?: string
  role?: string
  mailAccountId?: number
  element?: HTMLElement
} | null>(null)
function pickFolder(event: MouseEvent) {
  const element = (event.target as HTMLElement).closest<HTMLElement>('[data-folder-path],[data-folder-role]')
  if (!element) {
    event.stopPropagation()
    return
  }
  const section = element.closest<HTMLElement>('[data-mail-account]')?.dataset.mailAccount
  contextFolder.value = {
    path: element.dataset.folderPath,
    role: element.dataset.folderRole,
    mailAccountId: section ? Number(section) : undefined,
    element,
  }
}
/**
 * Touch has no right-click: a long press opens the same folder menu (the context menu handles the
 * timing). The press picks its folder up front; presses elsewhere never start the timer.
 */
function pressFolder(event: PointerEvent) {
  if (event.pointerType !== 'mouse') pickFolder(event)
}
// Lifting the finger after a long press must not also open the folder underneath it.
let folderMenuOpenedAt = 0
function folderMenuOpen(open: boolean) {
  if (open) folderMenuOpenedAt = Date.now()
}
function swallowPressClick(event: MouseEvent) {
  if (Date.now() - folderMenuOpenedAt < 800) {
    event.preventDefault()
    event.stopPropagation()
  }
}
const folderContextItems = computed(() => {
  const target = contextFolder.value
  if (!target) return []
  const open = () =>
    target.path
      ? chooseFolder(target.path, target.mailAccountId)
      : target.role === 'drafts' || target.role === 'outbox'
        ? chooseQueue(target.role)
        : chooseCollection(target.role as 'sent' | 'junk' | 'trash' | 'archive', target.mailAccountId)
  const disclosure = target.element
    ?.closest('.folder-tree-row')
    ?.querySelector<HTMLButtonElement>('.folder-disclosure')
  const canReceive = !!target.path || ['junk', 'trash', 'archive'].includes(target.role || '')
  const box = accountBoxes(target.mailAccountId).find(item => item.path === target.path)
  // Inbox and special-use folders are managed by the server and Settings → Mail, not here.
  const ordinary = !!box && !box.special_use && box.path.toLowerCase() !== 'inbox'
  return [
    [
      { label: 'Open', icon: 'i-lucide-folder-open', onSelect: open },
      ...(disclosure
        ? [
            {
              label:
                disclosure.getAttribute('aria-expanded') === 'true'
                  ? 'Collapse subfolders'
                  : 'Expand subfolders',
              icon: 'i-lucide-list-tree',
              onSelect: () => disclosure.click(),
            },
          ]
        : []),
    ],
    ...(selected.value.length && canReceive
      ? [
          [
            {
              label: `Move ${selected.value.length} selected here`,
              icon: 'i-lucide-folder-input',
              onSelect: () =>
                dropMail({ path: target.path, role: target.role, mailAccountId: target.mailAccountId }, [
                  ...selected.value,
                ]),
            },
          ],
        ]
      : []),
    ...(target.path
      ? [
          [
            {
              label: 'New subfolder…',
              icon: 'i-lucide-folder-plus',
              onSelect: () => editFolder('create', target.path, target.mailAccountId),
            },
            ...(ordinary
              ? [
                  {
                    label: 'Rename…',
                    icon: 'i-lucide-pencil',
                    onSelect: () => editFolder('rename', target.path, target.mailAccountId),
                  },
                  {
                    label: 'Delete…',
                    icon: 'i-lucide-trash-2',
                    color: 'error' as const,
                    onSelect: () => editFolder('delete', target.path, target.mailAccountId),
                  },
                ]
              : []),
          ],
          [
            {
              label: 'Copy folder path',
              icon: 'i-lucide-copy',
              onSelect: () => void navigator.clipboard.writeText(target.path!).catch(() => {}),
            },
          ],
        ]
      : []),
  ]
})

const mailboxes = computed<(FolderSource & { mail_account_id?: number | null })[]>(
  () => status.value?.mail.mailboxes || [],
)
/** One account's folders when there are several (a folder action needs to know which). */
/** In unified lists across several mail accounts, each row names its account. */
const unifiedAccountLabels = computed(() =>
  mailAccounts.value.length > 1 && !mailAccount.value
    ? Object.fromEntries(mailAccounts.value.map(account => [account.id, account.label || account.email]))
    : undefined,
)
const accountBoxes = (mailAccountId?: number) =>
  mailAccountId ? mailboxes.value.filter(box => box.mail_account_id === mailAccountId) : mailboxes.value
const folderDialog = ref<{ open: boolean; mode: FolderDialogMode; path?: string; mailAccountId?: number }>({
  open: false,
  mode: 'create',
})
function editFolder(mode: FolderDialogMode, path?: string, mailAccountId?: number) {
  folderDialog.value = { open: true, mode, path, mailAccountId }
}
async function folderEdited(path: string | null) {
  const { mode, path: previous, mailAccountId } = folderDialog.value
  await refreshStatus()
  if (mailAccountId !== mailAccount.value) return
  // Follow a renamed folder; leave a deleted one (or one inside it) for the Inbox.
  if (mode === 'rename' && path && previous && folder.value === previous) {
    chooseFolder(path, mailAccountId)
  } else if (
    mode === 'delete' &&
    folder.value &&
    !accountBoxes(mailAccountId).some(box => box.path === folder.value)
  ) {
    chooseFolder('INBOX', mailAccountId)
  }
}

async function compose(mode: 'new' | 'reply' | 'reply-all' | 'forward' = 'new') {
  composeBusy.value = true
  try {
    draftId.value = null
    await composerComponent.value?.create(mode, mode === 'new' ? undefined : message.value?.id)
    draftRefresh.value++
  } catch (e) {
    toast.add({ title: requestErrorMessage(e, 'Could not create a draft.'), color: 'error' })
  } finally {
    composeBusy.value = false
  }
}
function openDraft(id: string) {
  draftId.value = id
  composerOpen.value = true
}
const activeMailbox = computed(() =>
  status.value?.mail.mailboxes.find(
    box => box.path === folder.value && (!mailAccount.value || box.mail_account_id === mailAccount.value),
  ),
)
const messageIndex = computed(
  () => result.value?.messages.findIndex(row => row.id === message.value?.id) ?? -1,
)
// Long plain-text bodies arrive in chunks; fetch the rest automatically, within a sensible bound.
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

const { hueOf } = useCalendarHues()
const searchPanel = useTemplateRef<{ show: () => void }>('searchPanel')
const navigationPanel = useTemplateRef<{ show: () => void }>('navigationPanel')
const workspaceStore = useWorkspaceStore()
const currentRoute = useRoute()
const mailPanes = useTemplateRef<HTMLElement>('mailPanes')
useViewportSegments(mailPanes)
// Calendar and Contacts appear once a groupware account provides them (kept while status loads).
const primaryDestinations = computed(() =>
  primaryNav
    .filter(
      item =>
        !status.value || item.id === 'mail' || status.value.groupware?.[item.id as 'calendar' | 'contacts'],
    )
    .map(item => ({
      ...item,
      to: item.id === 'mail' ? workspaceStore.lastMailPath : workspacePath(item.id),
    })),
)
const secondaryDestinations = computed(() =>
  secondaryNav.map(item => ({ ...item, to: workspacePath(item.id) })),
)
const mobileBackLabel = computed(() =>
  view.value === 'mail' && (message.value || parseWorkspacePath(currentRoute.path)?.mail?.queueItem)
    ? 'Back to message list'
    : undefined,
)
function mobileBack() {
  if (queue.value) void navigateTo(mailBundlePath(tagFilter.value, mailQueuePath(queue.value)))
  else void closeMessage()
}
const helpOpen = ref(false)
const inMail = () => view.value === 'mail'
const go = (path: string) => () => void navigateTo(path)
const { handleKeydown } = useHotkeys(
  bindShortcuts({
    // Esc clears a selection first, then closes the open message.
    'close-message': {
      handler: () => (selected.value.length ? (selected.value = []) : void closeMessage()),
      when: () => inMail() && (!!message.value || selected.value.length > 0),
    },
    // Delete and Backspace trash the selection, or the open message, with the usual undo toast.
    trash: {
      handler: () => void mailAction('trash').catch(() => {}),
      when: () => inMail() && tagTargets.value.length > 0,
    },
    'trash-backspace': {
      handler: () => void mailAction('trash').catch(() => {}),
      when: () => inMail() && tagTargets.value.length > 0,
    },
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
function onMailShortcut(key: MailShortcutKey) {
  handleKeydown(new KeyboardEvent('keydown', { key, cancelable: true }))
}
</script>

<template>
  <div class="app-shell adaptive-shell">
    <WorkspaceNavigation
      ref="navigationPanel"
      :active="view"
      :title="view === 'mail' ? collectionTitle : title"
      :primary="primaryDestinations"
      :secondary="secondaryDestinations"
      :back-label="mobileBackLabel"
      :account="status?.account.email"
      @back="mobileBack"
      @sign-out="logout"
    >
      <template #search
        ><ArchiveSearch
          ref="searchPanel"
          :view="view"
          :hue-of="hueOf"
          :mail-accounts="mailAccounts"
          @navigate="navigateSearch"
          @help="helpOpen = true"
      /></template>
      <template #mobile-actions>
        <template v-if="message">
          <UButton
            icon="i-lucide-chevron-up"
            variant="ghost"
            color="neutral"
            aria-label="Previous message"
            :disabled="loading || messageIndex <= 0"
            @click="adjacentMessage(-1)"
          />
          <UButton
            icon="i-lucide-chevron-down"
            variant="ghost"
            color="neutral"
            aria-label="Next message"
            :disabled="loading || messageIndex < 0 || messageIndex >= (result?.messages?.length || 0) - 1"
            @click="adjacentMessage(1)"
          />
        </template>
        <UButton
          v-else-if="view === 'mail'"
          icon="i-lucide-square-pen"
          variant="soft"
          aria-label="Compose message"
          :loading="composeBusy"
          @click="compose()"
        />
      </template>
      <template v-if="view === 'mail'" #folders>
        <div
          class="mail-sidebar-context mail-sidebar-touch"
          @contextmenu.capture="pickFolder"
          @pointerdown.capture="pressFolder"
          @click.capture="swallowPressClick"
        >
          <UContextMenu :items="folderContextItems" @update:open="folderMenuOpen">
            <div class="mail-sidebar-body">
              <MailSidebar
                :boxes="status?.mail.mailboxes || []"
                :groups="status?.mail.collections"
                :total="status?.mail.messages || 0"
                :folder="folder"
                :collection="queue ? undefined : collection"
                :queue="queue"
                :filtered="!!(keywordFilter || mailTab === 'review')"
                :accounts="mailAccounts"
                :mail-account="mailAccount"
                @folder="chooseFolder"
                @collection="chooseCollection"
                @queue="chooseQueue"
                @drop="dropMail"
                @new-folder="editFolder('create', undefined, $event)"
              />
            </div>
          </UContextMenu>
        </div>
        <details v-if="tagData?.serverKeywords.length" class="server-keyword-nav">
          <summary>Server keywords</summary>
          <button
            v-for="item in tagData.serverKeywords"
            :key="item.keyword"
            data-server-keyword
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
      </template>
    </WorkspaceNavigation>
    <MailComposer
      ref="composerComponent"
      v-model:open="composerOpen"
      :draft-id="draftId"
      :sender="status?.account.email"
      :signature="mailPreferences?.signature"
      :accounts="mailAccounts"
      @changed="draftRefresh++"
    />
    <FolderDialog
      v-model:open="folderDialog.open"
      :mode="folderDialog.mode"
      :folder="accountBoxes(folderDialog.mailAccountId).find(box => box.path === folderDialog.path) || null"
      :boxes="accountBoxes(folderDialog.mailAccountId)"
      :mail-account-id="folderDialog.mailAccountId"
      @done="folderEdited"
    />
    <MailInspector v-model:open="inspectorOpen" :message-id="message?.id || null" />
    <ShortcutHelp v-model:open="helpOpen" />

    <AccountNotices :view="view" />
    <div v-if="view === 'mail'" class="page-toolbar">
      <span v-if="selected.length" class="toolbar-label">{{ selected.length }} selected</span>
      <UButton v-if="selected.length === 1" variant="ghost" color="neutral" @click="read(selected[0]!)"
        >Read message</UButton
      >
      <MailActions
        v-if="selected.length"
        bulk
        :message-ids="selected"
        :folder="folder"
        :targets="moveTargets"
        :mail-account-id="mailAccount"
        :tags="tagData?.tags || []"
        :busy="actionBusy"
        @action="act"
        @changed="tagsChanged"
        @suggest="suggestTags()"
      />
      <UButton
        v-if="selected.length"
        variant="ghost"
        color="neutral"
        class="shrink-0 whitespace-nowrap"
        @click="selected = []"
        >Clear selection</UButton
      >
      <nav v-if="!selected.length" class="bundle-nav" aria-label="Mail bundles">
        <button
          v-for="tag in bundles"
          :key="tag.id"
          :class="['bundle-button', 'bundle-tag', `tag-${tag.color}`, { active: tagFilter === tag.id }]"
          :aria-pressed="tagFilter === tag.id"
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
      <UButton
        class="page-compose"
        icon="i-lucide-square-pen"
        aria-label="Compose message"
        title="Compose message"
        variant="soft"
        :loading="composeBusy"
        @click="compose()"
        ><span class="page-action-label">Compose</span></UButton
      >
      <UButton
        icon="i-lucide-refresh-cw"
        aria-label="Refresh mail results"
        title="Refresh mail results"
        class="page-refresh"
        variant="ghost"
        color="neutral"
        :loading="loading"
        @click="refreshMail"
        ><span class="page-action-label">Refresh</span></UButton
      >
    </div>

    <div :class="['workspace', { 'with-folders': view === 'mail', 'reading-message': !!message }]">
      <MailFolderRail
        v-if="view === 'mail'"
        :folder="folder"
        :collection="collection"
        :queue="queue"
        @inbox="chooseFolder('INBOX')"
        @all="chooseFolder('')"
        @collection="chooseCollection"
        @queue="chooseQueue"
        @folders="navigationPanel?.show()"
      />
      <aside v-if="view === 'mail'" class="side-nav" aria-label="Mail folders">
        <div class="mail-sidebar-context" @contextmenu.capture="pickFolder">
          <UContextMenu :items="folderContextItems">
            <div class="mail-sidebar-body">
              <MailSidebar
                :boxes="status?.mail.mailboxes || []"
                :groups="status?.mail.collections"
                :total="status?.mail.messages || 0"
                :folder="folder"
                :collection="queue ? undefined : collection"
                :queue="queue"
                :filtered="!!(keywordFilter || mailTab === 'review')"
                :accounts="mailAccounts"
                :mail-account="mailAccount"
                @folder="chooseFolder"
                @collection="chooseCollection"
                @queue="chooseQueue"
                @drop="dropMail"
                @new-folder="editFolder('create', undefined, $event)"
              />
            </div>
          </UContextMenu>
        </div>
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
        <MailQueueView
          v-if="view === 'mail' && queue"
          ref="queueView"
          :queue="queue"
          :refresh-key="draftRefresh"
          :tag-id="tagFilter"
          @edit="openDraft"
          ><template #navigation
            ><USelect
              v-model="folderChoice"
              :items="folderOptions"
              aria-label="Mail folder"
              class="mobile-only" /></template
        ></MailQueueView>
        <div v-else-if="view === 'mail'" ref="mailPanes" class="pane-layout mail-panes">
          <section
            class="pane mail-list-pane"
            aria-label="Message list"
            :aria-busy="loading"
            @contextmenu.capture="pickMessage"
          >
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
                  }}<template
                    v-if="!loading && !tagFilter && mailTab === 'all' && !search && activeMailbox?.unread"
                    >, {{ activeMailbox.unread.toLocaleString('en-GB') }} unread</template
                  ></span
                ><span v-if="isIncomplete" class="indexing-note" title="Initial archive import is running"
                  ><UIcon name="i-lucide-loader-circle" class="animate-spin" />Indexing</span
                >
              </div>
              <USelect
                v-model="folderChoice"
                :items="folderOptions"
                aria-label="Mail folder"
                class="mobile-only"
              />
              <div class="list-filter-row">
                <div class="list-select">
                  <UCheckbox
                    :model-value="selected.length && !allSelected ? 'indeterminate' : allSelected"
                    :disabled="loading || !result?.messages?.length"
                    aria-label="Select all visible messages"
                    @update:model-value="toggleAll"
                  />
                  <UDropdownMenu :items="selectionItems" :content="{ align: 'start' }">
                    <UButton
                      icon="i-lucide-chevron-down"
                      variant="ghost"
                      color="neutral"
                      size="xs"
                      class="selection-menu"
                      aria-label="Select messages"
                      title="Select all, none, invert, unread…"
                      :disabled="loading || !result?.messages?.length"
                    />
                  </UDropdownMenu>
                </div>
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
            <UContextMenu v-else-if="result?.messages?.length" :items="mailContextItems">
              <MailList
                :rows="result.messages"
                :selected="selected"
                :current="message?.id"
                :reference-time="mailClock"
                :account-labels="unifiedAccountLabels"
                @read="read(Number($event))"
                @toggle="toggle(Number($event))"
                @select="selected = $event"
                @context="contextIds = $event"
              />
            </UContextMenu>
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
          <section class="pane mail-reader-pane" aria-label="Message reader">
            <div v-if="message" class="pane-toolbar mail-reader-toolbar">
              <MailActions
                :message-ids="[message.id]"
                :flags="message.flags"
                :folder="message.folder"
                :targets="moveTargets"
                :mail-account-id="message.mailAccountId ?? undefined"
                :tags="tagData?.tags || []"
                :busy="actionBusy || composeBusy"
                @action="
                  (action, destination, account) =>
                    mailAction(action, destination, message ? [message.id] : [], true, account).catch(
                      () => {},
                    )
                "
                @compose="compose"
                @inspect="inspectorOpen = true"
                @changed="tagsChanged"
                @suggest="suggestTags([message.id])"
              />
              <nav class="mail-reader-navigation" aria-label="Message navigation">
                <UButton
                  icon="i-lucide-chevron-up"
                  variant="ghost"
                  color="neutral"
                  :disabled="loading || messageIndex <= 0"
                  @click="adjacentMessage(-1)"
                  ><span class="nav-text">Previous</span></UButton
                >
                <UButton
                  icon="i-lucide-chevron-down"
                  variant="ghost"
                  color="neutral"
                  :disabled="
                    loading || messageIndex < 0 || messageIndex >= (result?.messages?.length || 0) - 1
                  "
                  @click="adjacentMessage(1)"
                  ><span class="nav-text">Next</span></UButton
                >
                <UButton icon="i-lucide-x" variant="ghost" color="neutral" @click="closeMessage"
                  ><span class="nav-text">Close</span></UButton
                >
              </nav>
            </div>
            <article v-if="message" class="pane-scroll">
              <MailMessageHeader :message="message" @review="reviewTag" />
              <div class="reader-body-content">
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
                <MailHtmlView
                  :key="message.id"
                  :message-id="message.id"
                  :text="message.text"
                  @shortcut="onMailShortcut"
                  @ready="renderedId = $event"
                />
              </div>
            </article>

            <div v-if="!message" class="pane-empty">
              <UIcon name="i-lucide-mail-open" />
              <h2>{{ loading ? 'Loading message…' : 'Select a message' }}</h2>
              <p class="muted">Choose a message from the list to read it here.</p>
            </div>
          </section>
        </div>
        <CalendarView v-else-if="view === 'calendar'" :detail="calendarDetail" :search="search" />
        <ContactsView v-else-if="view === 'contacts'" :detail="contactDetail" :search="search" />

        <ConnectView v-else-if="view === 'mcp'" :url="status?.mcp.url" :ready="!statusError" />
        <ActivityView
          v-else-if="view === 'activity'"
          :status="status"
          :syncing="syncPending"
          @sync="sync"
          @open-draft="openDraft"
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
          {
            'status-error': status?.groupware?.configured && latestDav?.status === 'error',
            'status-busy': status?.groupware?.configured && latestDav?.status === 'running',
          },
        ]"
        ><span class="status-dot" />{{ status?.groupware?.label || 'Groupware' }}
        {{
          !status?.groupware?.configured
            ? 'not connected'
            : latestDav?.status === 'error'
              ? 'error'
              : latestDav?.status === 'running'
                ? 'syncing'
                : latestDav?.status === 'success'
                  ? 'synced'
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
