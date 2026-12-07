<script setup lang="ts">
import { useCalendarList, useMailPreferences } from '~/composables/useAccountQuery'
import { useMailMenus } from '~/composables/useMailMenus'
import { useScrollChrome } from '~/composables/useScrollChrome'
import { useNavMotion } from '~/composables/useNavMotion'
import { usePaneWidths } from '~/composables/usePaneWidths'
import type { DropdownMenuItem } from '@nuxt/ui'
import type { MailListEmptyKind } from '~/components/MailListEmpty.vue'
import type { MailActionKind, MailActionResult } from '../../shared/mail'
import { mailUndoFailed } from '../../shared/mail'
import type { MailShortcutKey } from '../../shared/mail-shortcuts'
import type { MailtoDraft } from '../../shared/mail-links'
import { mailActionFeedback } from '~/utils/mail-action-feedback'
import { useCalendarHues } from '../composables/useCalendarHues'
import type { FolderDialogMode } from '~/components/FolderDialog.vue'
import { pullThreshold, usePullToRefresh } from '~/composables/usePullToRefresh'
import '~/assets/responsive.css'
import { requestErrorMessage } from '~/utils/request-error'
import { useInboxTriage } from '~/composables/useInboxTriage'
import { cardPageTotals, inboxDayLabel, type InboxBundle, type InboxDay } from '~/utils/inbox-cards'
definePageMeta({ path: '/:workspace(.*)*', key: 'workspace' })
if (!parseWorkspacePath(useRoute().path)) throw createError({ statusCode: 404, message: 'Page not found' })
const mailClock = useMailClock()
const { appearance } = useAppearance()
useAppearanceHead(appearance)
const workspace = await useWorkspace()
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
  showFlagChange,
  refreshStatus,
  search,
  folder,
  collection,
  queue,
  filesOpen,
  offset,
  mailTab,
  tagFilter,
  keywordFilter,
  mailTabs,
  loading,
  loadError,
  result,
  message,
  readerId,
  readerMessage,
  readerError,
  calendarDetail,
  contactDetail,
  selected,
  heldMessages,
  showHeldMessages,
  syncPending,
  filterTags,
  inboxView,
  cardsActive,
  inboxBundles,
  cardCursors,
  tagTargets,
  moveTargets,
  mailAccount,
  mailAccounts,
  folderChoice,
  folderOptions,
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
  chooseFiles,
  chooseBundle,
  chooseKeyword,
  showReview,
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
} = workspace
const toast = useToast()
const mailListPane = ref<HTMLElement>()
const mailHtmlView = ref<{ menuItems: { label: string; icon: string; onSelect: () => void }[] }>()
const coarsePointer = ref(false)
const pullRefresh = usePullToRefresh(mailListPane, () => load())
onMounted(() => {
  coarsePointer.value = window.matchMedia('(pointer: coarse)').matches
})
const { data: session } = useNuxtData<{ user?: { mailConnected: boolean; accountId?: string } }>(
  'auth-session',
)
// The Android and desktop apps sign up for notifications on their own once the workspace opens.
const deviceNotifications = useNotifications(session.value?.user?.accountId || '')
onMounted(() => void deviceNotifications.autoRegister())
/** A new user without a mailbox sees how to connect one instead of an empty folder. */
const mailConnected = computed(() => session.value?.user?.mailConnected !== false)
const triage = useInboxTriage(() => Promise.all([refreshAnnotations(), refreshStatus(), refreshTags()]))
const cardPage = computed(() => (cardsActive.value ? result.value?.grouped : undefined))
const cardTotals = computed(() => cardPageTotals(cardPage.value))
const inboxCursorDepth = computed(() => cardCursors.value.length)
const accountLabels = computed(() =>
  Object.fromEntries(mailAccounts.value.map(account => [account.id, account.label || account.email])),
)
/** The Mark all done scope: the day, the open account and the list filters of the card inbox. */
function triageScope(day: string) {
  return {
    day,
    mailAccountId: mailAccount.value,
    unread: mailTab.value === 'unread' || undefined,
    flagged: mailTab.value === 'starred' || undefined,
    hasAttachments: mailTab.value === 'attachments' || undefined,
    tagId: tagFilter.value,
  }
}
function markDay(day: InboxDay) {
  void triage.preview(triageScope(day.day), {
    day: day.day,
    dayLabel: inboxDayLabel(day.day, mailClock.value),
  })
}
function archiveBundle(day: InboxDay, bundle: InboxBundle) {
  void triage.preview(
    { ...triageScope(day.day), tagId: undefined, bundleTagId: bundle.tag.id },
    { day: day.day, dayLabel: inboxDayLabel(day.day, mailClock.value), bundle: bundle.tag.name },
  )
}
const mailPreferencesQuery = useMailPreferences()
const mailPreferences = mailPreferencesQuery.data
await mailPreferencesQuery.refresh()
const pendingActionIds = reactive(new Set<number>())
const readerBusy = computed(() => !!readerMessage.value && pendingActionIds.has(readerMessage.value.id))
const selectionBusy = computed(() => selected.value.some(id => pendingActionIds.has(id)))
const composeBusy = ref(false)
const composerOpen = ref(false)
const composerComponent = useTemplateRef<{
  create: (
    mode: 'new' | 'reply' | 'reply-all' | 'forward',
    messageId?: number,
    draft?: MailtoDraft,
  ) => Promise<void>
}>('composerComponent')
const draftId = ref<string | null>(null)
const draftRefresh = ref(0)
/** Tag filter, Needs review and, in the Inbox, the Cards/Classic switch. */
const listTools = computed(() => ({
  tags: filterTags.value,
  tagFilter: tagFilter.value,
  reviewCount: tagData.value?.classification.review || 0,
  reviewActive: mailTab.value === 'review',
  view:
    !queue.value &&
    !collection.value &&
    folder.value.toLowerCase() === 'inbox' &&
    !search.value &&
    mailTab.value !== 'review'
      ? inboxView.view.value
      : undefined,
}))
/** Why the open list is empty: an empty inbox with no filter is inbox zero. */
const emptyKind = computed<MailListEmptyKind>(() => {
  if (search.value) return 'search'
  if (mailTab.value !== 'all') return 'filter'
  if (tagFilter.value || keywordFilter.value) return 'tag'
  return !queue.value && !collection.value && folder.value.toLowerCase() === 'inbox' ? 'inbox-zero' : 'folder'
})
const inspectorOpen = ref(false)
const inspectorTab = ref<'headers' | 'authentication'>('headers')
function openInspector(tab: 'headers' | 'authentication') {
  inspectorTab.value = tab
  inspectorOpen.value = true
}
const renderedId = ref<number | null>(null)
const readerActive = computed(
  () => view.value === 'mail' && !composerOpen.value && !inspectorOpen.value && !readerBusy.value,
)
const markDelay = computed(
  () => mailPreferences.value?.markReadDelay ?? (mailPreferences.value?.markReadDelay === null ? null : 3),
)
const autoRead = useAutoRead(message, renderedId, markDelay, readerActive, async id => {
  await mailAction('read', undefined, [id], false)
})
watch(
  () => message.value?.id,
  () => {
    renderedId.value = null
  },
)
function mailSubject(id: number) {
  return readerMessage.value?.id === id
    ? readerMessage.value.subject
    : result.value?.messages.find(row => row.id === id)?.subject
}
const phoneToast = () => window.matchMedia('(width < 700px)').matches
/** The latest mail action's toast; a new action replaces it, so Undo is always for the latest. */
function showActionToast(action: MailActionKind, result: MailActionResult, subject?: string) {
  const feedback = mailActionFeedback(action, result, subject)
  if (actionToast) toast.remove(actionToast)
  const notification = toast.add({
    title: feedback.title,
    description: feedback.description,
    icon: feedback.icon,
    progress: false,
    // A phone shows the toast as a brief bar; a desktop keeps Undo in reach longer.
    duration: phoneToast() ? (feedback.canUndo ? 5000 : 2500) : feedback.canUndo ? 12000 : 4000,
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
  actionToast = notification.id
}
async function mailAction(
  action: MailActionKind,
  destination?: string,
  ids = tagTargets.value,
  offerUndo = true,
  mailAccountId?: number,
) {
  if (!ids.length || ids.some(id => pendingActionIds.has(id))) return
  const reader = captureReader()
  const subject = ids.length === 1 ? mailSubject(ids[0]!) : undefined
  if (action === 'unread' && reader.id !== null && ids.includes(reader.id)) {
    autoRead.suppress(reader.id)
  }
  for (const id of ids) pendingActionIds.add(id)
  // Read and star changes show at once; the server result reconciles them.
  const undoFlagChange = showFlagChange(action, ids)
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
    if (offerUndo && result.changes.length) showActionToast(action, result, subject)
  } catch (e) {
    undoFlagChange()
    toast.add({ title: requestErrorMessage(e, 'Mail action failed. Try again.'), color: 'error' })
    throw e
  } finally {
    for (const id of ids) pendingActionIds.delete(id)
  }
}
function act(action: MailActionKind, ids: number[], destination?: string, mailAccountId?: number) {
  void mailAction(action, destination, ids, true, mailAccountId).catch(() => {})
}
// ── Selection, right-click menus and drag and drop ────────────────────────
const {
  selectionItems,
  mailContextItems,
  folderContextItems,
  setContextMessages,
  pickMessage,
  pickFolder,
  pressFolder,
  swallowPressClick,
  folderMenuOpen,
  dropMail,
  accountBoxes,
} = useMailMenus(workspace, mailAction, { compose, editFolder })

/** In unified lists across several mail accounts, each row names its account. */
const unifiedAccountLabels = computed(() =>
  mailAccounts.value.length > 1 && !mailAccount.value
    ? Object.fromEntries(mailAccounts.value.map(account => [account.id, account.label || account.email]))
    : undefined,
)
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

async function compose(mode: 'new' | 'reply' | 'reply-all' | 'forward' = 'new', draft?: MailtoDraft) {
  composeBusy.value = true
  try {
    draftId.value = null
    await composerComponent.value?.create(mode, mode === 'new' ? undefined : readerMessage.value?.id, draft)
    draftRefresh.value++
  } catch (e) {
    toast.add({ title: requestErrorMessage(e, 'Could not create a draft.'), color: 'error' })
  } finally {
    composeBusy.value = false
  }
}
function composeLink(draft: MailtoDraft) {
  if (!composerOpen.value && !composeBusy.value) void compose('new', draft)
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
/** The toast of the latest mail action, which the next action replaces. */
let actionToast: string | number | undefined
// The end of an import is worth marking: when indexing that was running during this visit finishes,
// say so once. A page that opens on a complete index stays quiet.
let indexingSeen = false
watch(isIncomplete, incomplete => {
  if (incomplete) {
    indexingSeen = true
    return
  }
  if (!indexingSeen) return
  indexingSeen = false
  const total = status.value?.mail.messages ?? 0
  toast.add({
    title: 'All your mail is in',
    description: `${total.toLocaleString('en-GB')} messages indexed and ready to search.`,
    icon: 'i-lucide-circle-check',
    progress: false,
  })
})
/** Folder list and message list widths the person dragged to, on desktop layouts. */
const paneWidths = usePaneWidths()
const mailSidebar = ref<HTMLElement | null>(null)
/** On a phone, opening a message pushes the reader in and closing it brings the list back. */
const readerMotion = useNavMotion(() => !!readerId.value)
/** Sent mail lists its recipients, whether Sent was opened as the shortcut or as its folder. */
const sentList = computed(
  () =>
    collection.value === 'sent' ||
    (!!activeMailbox.value &&
      !!status.value?.mail.collections
        .find(group => group.role === 'sent')
        ?.ids.includes(activeMailbox.value.id)),
)
const messageIndex = computed(
  () => result.value?.messages.findIndex(row => row.id === readerMessage.value?.id) ?? -1,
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
// Phone bars slide away while a view scrolls down; a selection keeps them, with its toolbar.
const shell = useTemplateRef<HTMLElement>('shell')
const scrollChrome = useScrollChrome(shell, () => !selected.value.length)
watch(view, scrollChrome.reset)
// The phone list header offers the message filter as one chip instead of the segmented control.
const listFilters = computed(() => mailTabs.filter(tab => tab.value !== 'review'))
const listFilterLabel = computed(() => mailTabs.find(tab => tab.value === mailTab.value)?.label || 'All')
const listFilterItems = computed<DropdownMenuItem[]>(() =>
  listFilters.value.map(tab => ({
    label: tab.label,
    type: 'checkbox' as const,
    checked: mailTab.value === tab.value,
    onSelect: () => (mailTab.value = tab.value),
  })),
)
// Calendar and Contacts appear once a groupware account provides them (kept while status loads).
const primaryDestinations = computed(() =>
  primaryNav
    .filter(
      item =>
        !status.value ||
        (item.id !== 'calendar' && item.id !== 'contacts') ||
        status.value.groupware?.[item.id],
    )
    .map(item => ({
      ...item,
      to: item.id === 'mail' ? workspaceStore.lastMailPath : workspacePath(item.id),
    })),
)
const secondaryDestinations = computed(() =>
  secondaryNav.map(item => ({ ...item, to: workspacePath(item.id) })),
)
const mobileBackLabel = computed(() => {
  const target = parseWorkspacePath(currentRoute.path)
  if (view.value === 'mail' && (readerId.value || target?.mail?.queueItem)) return 'Back to message list'
  return view.value === 'contacts' && target?.entityId ? 'Back to contacts' : undefined
})
function mobileBack() {
  if (view.value === 'contacts') void navigateTo('/contacts')
  else if (queue.value) void navigateTo(mailBundlePath(tagFilter.value, mailQueuePath(queue.value)))
  else void closeMessage()
}
const calendarView = useTemplateRef<{ create: () => void }>('calendarView')
const contactsView = useTemplateRef<{ create: () => void }>('contactsView')
const calendarList = useCalendarList()
// New event waits for a calendar that accepts writes.
const canCreateEvent = computed(() => (calendarList.data.value || []).some(calendar => calendar.writable))
const helpOpen = ref(false)
const inMail = () => view.value === 'mail'
const go = (path: string) => () => void navigateTo(path)
function filingShortcut(action: 'trash' | 'junk') {
  return {
    when: () => inMail() && tagTargets.value.length > 0,
    handler: (event: KeyboardEvent) => {
      if (!event.repeat) act(action, tagTargets.value)
    },
  }
}
const { handleKeydown } = useHotkeys(
  bindShortcuts({
    // Esc clears a selection first, then closes the open message.
    'close-message': {
      handler: () => (selected.value.length ? (selected.value = []) : void closeMessage()),
      when: () => inMail() && (!!readerMessage.value || selected.value.length > 0),
    },
    trash: filingShortcut('trash'),
    'trash-backspace': filingShortcut('trash'),
    junk: filingShortcut('junk'),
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
const folderNav = computed(() => ({
  sidebar: {
    boxes: status.value?.mail.mailboxes || [],
    groups: status.value?.mail.collections,
    total: status.value?.mail.messages || 0,
    folder: folder.value,
    collection: queue.value ? undefined : collection.value,
    queue: queue.value,
    files: filesOpen.value,
    filtered: !!(keywordFilter.value || mailTab.value === 'review' || filesOpen.value),
    accounts: mailAccounts.value,
    mailAccount: mailAccount.value,
    onFolder: chooseFolder,
    onCollection: chooseCollection,
    onQueue: chooseQueue,
    onFiles: chooseFiles,
    onDrop: dropMail,
    onNewFolder: (id?: number) => editFolder('create', undefined, id),
  },
  folderContextItems: folderContextItems.value,
  keywords: tagData.value?.serverKeywords || [],
  keywordFilter: keywordFilter.value,
  pickFolder,
  pressFolder,
  swallowPressClick,
  folderMenuOpen,
  chooseKeyword,
}))
</script>

<template>
  <div ref="shell" :class="['app-shell', 'adaptive-shell', { 'chrome-hidden': scrollChrome.hidden.value }]">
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
      <template v-if="readerMessage" #mobile-actions>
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
      <template v-if="view === 'mail'" #folders>
        <MailFolderNav v-bind="folderNav" touch />
      </template>
    </WorkspaceNavigation>
    <!-- Phones: Compose, New event or New contact float in the corner of the list. -->
    <template v-if="!mobileBackLabel">
      <UButton
        v-if="view === 'mail' && mailConnected"
        class="mobile-create-action"
        icon="i-lucide-square-pen"
        aria-label="Compose message"
        :loading="composeBusy"
        @click="compose()"
      />
      <UButton
        v-else-if="view === 'calendar' && canCreateEvent"
        class="mobile-create-action"
        icon="i-lucide-plus"
        aria-label="New event"
        @click="calendarView?.create()"
      />
      <UButton
        v-else-if="view === 'contacts'"
        class="mobile-create-action"
        icon="i-lucide-user-plus"
        aria-label="New contact"
        @click="contactsView?.create()"
      />
    </template>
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
    <InboxTriageDialog
      v-model:open="triage.open.value"
      :phase="triage.phase.value"
      :status="triage.status.value"
      :target="triage.target.value"
      :error="triage.error.value"
      :account-labels="accountLabels"
      @confirm="triage.confirm"
      @resume="triage.resume"
    />
    <MailInspector
      v-model:open="inspectorOpen"
      :message-id="readerMessage?.id || null"
      :initial-tab="inspectorTab"
    />
    <ShortcutHelp v-model:open="helpOpen" />

    <AccountNotices :view="view" />
    <!-- Without a mailbox there is nothing to filter, refresh or send from. -->
    <!-- From tablet width up the bar shows only for a selection; the list header holds the tools. -->
    <div
      v-if="view === 'mail' && mailConnected"
      :class="[
        'page-toolbar',
        'mail-toolbar',
        { 'files-toolbar': filesOpen, 'has-selection': selected.length },
      ]"
    >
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
        :busy="selectionBusy"
        @action="act"
        @changed="tagsChanged"
        @suggest="suggestTags()"
      />
      <UButton
        v-if="selected.length"
        icon="i-lucide-x"
        variant="ghost"
        color="neutral"
        class="selection-clear shrink-0 whitespace-nowrap"
        aria-label="Clear selection"
        @click="selected = []"
        ><span class="selection-clear-label">Clear selection</span></UButton
      >
      <span class="toolbar-spacer" />
    </div>

    <div
      :class="[
        'workspace',
        { 'with-folders': view === 'mail', 'reading-message': !!readerId },
        readerMotion && `nav-${readerMotion}`,
      ]"
      :style="paneWidths.style.value"
    >
      <MailFolderRail
        v-if="view === 'mail'"
        :folder="folder"
        :collection="collection"
        :queue="queue"
        :files="filesOpen"
        @inbox="chooseFolder('INBOX')"
        @all="chooseFolder('')"
        @collection="chooseCollection"
        @queue="chooseQueue"
        @files="chooseFiles"
        @folders="navigationPanel?.show()"
      />
      <aside v-if="view === 'mail'" ref="mailSidebar" class="side-nav" aria-label="Mail folders">
        <MailFolderNav v-bind="folderNav" />
      </aside>
      <PaneResizer
        v-if="view === 'mail'"
        pane="sidebar"
        label="Resize the folder list"
        :target="mailSidebar"
        @resize="paneWidths.set('sidebar', $event)"
        @reset="paneWidths.reset('sidebar')"
      />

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
        <FilesView v-if="view === 'mail' && filesOpen"
          ><template #compose
            ><MailComposeButton
              v-if="mailConnected"
              inline
              :busy="composeBusy"
              @compose="compose()" /></template
        ></FilesView>
        <MailQueueView
          v-else-if="view === 'mail' && queue"
          :queue="queue"
          :refresh-key="draftRefresh"
          :tag-id="tagFilter"
          @edit="openDraft"
          @compose-link="composeLink"
          ><template #navigation
            ><USelect
              v-model="folderChoice"
              :items="folderOptions"
              aria-label="Mail folder"
              class="mobile-only" /></template
          ><template #compose
            ><MailComposeButton v-if="mailConnected" :busy="composeBusy" @compose="compose()" /></template
        ></MailQueueView>
        <div v-else-if="view === 'mail'" ref="mailPanes" class="pane-layout mail-panes">
          <PaneResizer
            pane="list"
            label="Resize the message list"
            :target="mailListPane"
            @resize="paneWidths.set('list', $event)"
            @reset="paneWidths.reset('list')"
          />
          <section
            ref="mailListPane"
            class="pane mail-list-pane"
            aria-label="Message list"
            :aria-busy="loading"
            @contextmenu.capture="pickMessage"
          >
            <Teleport to="body">
              <div
                v-if="pullRefresh.pull.value > 0 || pullRefresh.refreshing.value"
                :class="['pull-spinner', { 'is-refreshing': pullRefresh.refreshing.value }]"
                :style="{ '--pull-progress': Math.min(1, pullRefresh.pull.value / pullThreshold) }"
                role="status"
                :aria-label="pullRefresh.refreshing.value ? 'Refreshing' : 'Pull to refresh'"
              >
                <span v-for="bar in 12" :key="bar" :style="{ '--bar': bar - 1 }" />
              </div>
            </Teleport>
            <header class="pane-header">
              <div class="pane-title">
                <h1>{{ collectionTitle }}</h1>
                <MailListTools
                  v-if="mailConnected"
                  compact
                  class="mail-header-tools"
                  v-bind="listTools"
                  @tag="chooseBundle"
                  @review="showReview"
                  @view="inboxView.choose"
                />
                <UButton
                  v-if="mailConnected"
                  class="list-refresh"
                  icon="i-lucide-refresh-cw"
                  variant="ghost"
                  color="neutral"
                  size="xs"
                  aria-label="Refresh message list"
                  :loading="loading"
                  @click="load()"
                />
              </div>
              <div v-if="mailConnected" class="pane-subline">
                <span v-if="cardPage" role="status"
                  >{{
                    loading
                      ? 'Loading…'
                      : `${cardTotals.total.toLocaleString('en-GB')} ${cardTotals.total === 1 ? 'message' : 'messages'} on ${cardTotals.days.toLocaleString('en-GB')} ${cardTotals.days === 1 ? 'day' : 'days'}`
                  }}<template v-if="!loading && cardTotals.unread"
                    >, {{ cardTotals.unread.toLocaleString('en-GB') }} unread</template
                  ></span
                ><span v-else role="status"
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
                v-if="mailConnected"
                v-model="folderChoice"
                :items="folderOptions"
                aria-label="Mail folder"
                class="mobile-only"
              />
              <div v-if="mailConnected" class="list-filter-row">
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
                <SegmentedControl v-model="mailTab" label="Filter messages" :items="listFilters" />
                <UDropdownMenu :items="listFilterItems" :content="{ align: 'end' }">
                  <UButton
                    class="mail-filter-chip"
                    :variant="mailTab === 'all' ? 'ghost' : 'soft'"
                    color="neutral"
                    size="sm"
                    trailing-icon="i-lucide-chevron-down"
                    :aria-label="`Filter messages: ${listFilterLabel}`"
                    >{{ listFilterLabel }}</UButton
                  >
                </UDropdownMenu>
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
            <!-- New mail waits while messages are selected, so rows do not move under the selection. -->
            <div v-if="heldMessages" class="held-mail" role="status">
              <UButton icon="i-lucide-arrow-up" size="sm" variant="soft" @click="showHeldMessages()"
                >Show {{ heldMessages.toLocaleString('en-GB') }} new
                {{ heldMessages === 1 ? 'message' : 'messages' }}</UButton
              >
            </div>
            <div v-if="loading && !result" class="mail-list-loading">
              <RowSkeleton card />
            </div>
            <UContextMenu
              v-else-if="cardPage?.days.length"
              :items="mailContextItems"
              :disabled="coarsePointer"
            >
              <InboxCardList
                :page="cardPage"
                :expansions="inboxBundles.open.value"
                :selected="selected"
                :current="readerMessage?.id"
                :reference-time="mailClock"
                :account-labels="unifiedAccountLabels"
                triage
                @read="read"
                @select="selected = $event"
                @context="setContextMessages"
                @swipe="(action, id) => mailAction(action, undefined, [id]).catch(() => {})"
                @toggle="inboxBundles.toggle"
                @more="inboxBundles.more"
                @mark-day="markDay"
                @archive-bundle="archiveBundle"
                @view-tag="chooseBundle"
              />
            </UContextMenu>
            <UContextMenu
              v-else-if="!cardPage && result?.messages?.length"
              :items="mailContextItems"
              :disabled="coarsePointer"
            >
              <MailList
                :rows="result.messages"
                :selected="selected"
                :current="readerMessage?.id"
                :reference-time="mailClock"
                :account-labels="unifiedAccountLabels"
                :sent="sentList"
                native-swipe
                @read="read(Number($event))"
                @select="selected = $event"
                @context="setContextMessages"
                @swipe="(action, id) => mailAction(action, undefined, [id]).catch(() => {})"
              />
            </UContextMenu>
            <div v-else-if="!loading && !loadError && !mailConnected" class="pane-empty">
              <UIcon mode="svg" name="i-lucide-plug" />
              <h2>No mailbox connected yet</h2>
              <p class="muted">Connect a mailbox to bring in your mail. Postroom indexes it here.</p>
              <UButton to="/settings/accounts" icon="i-lucide-plus">Connect mailbox</UButton>
            </div>
            <MailListEmpty v-else-if="!loading && !loadError" :kind="emptyKind" @show-all="mailTab = 'all'" />
            <ListPager
              v-if="cardPage && (cardPage.nextCursor || inboxCursorDepth)"
              :offset="inboxCursorDepth"
              :total="0"
              :has-next="!!cardPage.nextCursor"
              :disabled="loading"
              :label="`Page ${(inboxCursorDepth + 1).toLocaleString('en-GB')}`"
              previous-label="Newer messages"
              next-label="Older messages"
              @previous="page(false)"
              @next="page(true)"
            />
            <ListPager
              v-else-if="!cardPage && result?.messages?.length && (offset || result.nextOffset !== null)"
              :offset="offset"
              :total="result.total"
              :has-next="result.nextOffset !== null"
              :disabled="loading"
              previous-label="Previous messages"
              next-label="Next messages"
              @previous="page(false)"
              @next="page(true)"
            />
          </section>
          <section class="pane mail-reader-pane" aria-label="Message reader">
            <MailComposeButton v-if="mailConnected" :busy="composeBusy" @compose="compose()" />
            <div v-if="readerMessage" class="pane-toolbar mail-reader-toolbar">
              <MailActions
                :key="readerMessage.id"
                :message-ids="[readerMessage.id]"
                :flags="readerMessage.flags"
                :folder="readerMessage.folder"
                :targets="moveTargets"
                :mail-account-id="readerMessage.mailAccountId ?? undefined"
                :tags="tagData?.tags || []"
                :busy="readerBusy || composeBusy"
                :extra-items="mailHtmlView?.menuItems"
                @action="act"
                @compose="compose"
                @inspect="openInspector('headers')"
                @changed="tagsChanged"
                @suggest="suggestTags([readerMessage.id])"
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
            <article v-if="readerMessage" class="pane-scroll">
              <MailMessageHeader
                :message="readerMessage"
                :available="tagData?.tags || []"
                @review="reviewTag"
              />
              <div v-if="message" class="reader-body-content">
                <MailAttachments :message-id="message.id" :files="message.attachments" />
                <MailHtmlView
                  ref="mailHtmlView"
                  :key="message.id"
                  :message-id="message.id"
                  :text="message.text"
                  with-authentication
                  @shortcut="onMailShortcut"
                  @authentication="openInspector('authentication')"
                  @compose-link="composeLink"
                  @ready="renderedId = $event"
                />
              </div>
              <UAlert v-else-if="readerError" color="error" :description="readerError" />
              <ReaderSkeleton v-else />
            </article>

            <div v-else-if="readerError" class="pane-empty" role="alert">
              <UIcon mode="svg" name="i-lucide-mail-x" />
              <h2>This message could not be opened</h2>
              <p>{{ readerError }}</p>
              <UButton variant="soft" color="neutral" icon="i-lucide-x" @click="closeMessage"
                >Close message</UButton
              >
            </div>
            <div v-else class="pane-empty">
              <UIcon mode="svg" name="i-lucide-mail-open" />
              <h2>{{ loading ? 'Loading message…' : 'Select a message' }}</h2>
              <p class="muted">Choose a message from the list to read it here.</p>
            </div>
          </section>
        </div>
        <CalendarView
          v-else-if="view === 'calendar'"
          ref="calendarView"
          :detail="calendarDetail"
          :search="search"
        />
        <ContactsView
          v-else-if="view === 'contacts'"
          ref="contactsView"
          :detail="contactDetail"
          :search="search"
          @compose-link="composeLink"
        />

        <ConnectView v-else-if="view === 'mcp'" :url="status?.mcp.url" :ready="!statusError" />
        <ActivityView
          v-else-if="view === 'activity'"
          :status="status"
          :syncing="syncPending"
          @sync="sync"
          @open-draft="openDraft"
        />
        <SettingsView v-else-if="view === 'settings'" :status="status" @sign-out="logout" />
      </main>
    </div>

    <WorkspaceStatusBar :status="status" />
  </div>
</template>

<style src="~/assets/mail.css"></style>
