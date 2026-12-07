import { fileAttachments, type MailActionKind } from '../../shared/mail'
import type { FolderDialogMode } from '~/components/FolderDialog.vue'
import { sectionMenuItems } from '~/utils/collections'
import type { FolderSource } from '~/utils/folders'
import type { useWorkspace } from './useWorkspace'

type MenuWorkspace = Pick<
  Awaited<ReturnType<typeof useWorkspace>>,
  | 'result'
  | 'status'
  | 'folder'
  | 'collection'
  | 'selected'
  | 'moveTargets'
  | 'mailAccount'
  | 'read'
  | 'suggestTags'
  | 'chooseFolder'
  | 'chooseQueue'
  | 'chooseCollection'
>
type MailAction = (
  kind: MailActionKind,
  destination?: string,
  ids?: number[],
  offerUndo?: boolean,
  mailAccountId?: number,
) => Promise<unknown>
type MenuActions = {
  compose: (mode: 'reply' | 'reply-all' | 'forward') => Promise<void>
  editFolder: (mode: FolderDialogMode, path?: string, mailAccountId?: number) => void
}

export function useMailMenus(
  workspace: MenuWorkspace,
  mailAction: MailAction,
  { compose, editFolder }: MenuActions,
) {
  const {
    result,
    status,
    folder,
    collection,
    selected,
    moveTargets,
    mailAccount,
    read,
    suggestTags,
    chooseFolder,
    chooseQueue,
    chooseCollection,
  } = workspace
  const copyText = useClipboardCopy()
  const mailboxes = computed<(FolderSource & { mail_account_id?: number | null })[]>(
    () => status.value?.mail.mailboxes || [],
  )
  // A folder action needs to know which account owns the folder.
  const accountBoxes = (mailAccountId?: number) =>
    mailAccountId ? mailboxes.value.filter(box => box.mail_account_id === mailAccountId) : mailboxes.value
  type MailRow = { id: number; flags: string[]; attachments?: { inline?: boolean }[] }
  const rows = computed<MailRow[]>(() => result.value?.messages || [])
  const junkPaths = computed<string[]>(
    () =>
      status.value?.mail.collections?.find((group: { role: string }) => group.role === 'junk')?.paths || [],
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
        onSelect: pick(row => fileAttachments(row.attachments).length > 0),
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
            {
              label: selected.value.includes(first) ? 'Deselect' : 'Select',
              icon: 'i-lucide-circle-check',
              onSelect: () => {
                selected.value = selected.value.includes(first)
                  ? selected.value.filter(id => id !== first)
                  : [...selected.value, first]
              },
            },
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
          children: sectionMenuItems(
            moveTargets.value.map(target => ({
              label: target.label,
              items: target.folders
                .filter(path => path !== folder.value || target.mailAccountId !== mailAccount.value)
                .map(name => ({ name, accountId: target.mailAccountId })),
            })),
            'i-lucide-folder',
            item => run('move', item.name, item.accountId)(),
          ),
        },
      ],
      [{ label: 'Suggest tags with AI', icon: 'i-lucide-sparkles', onSelect: () => void suggestTags(ids) }],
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
    const element = (event.target as HTMLElement).closest<HTMLElement>(
      '[data-folder-path],[data-folder-role]',
    )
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
    // The server and each mail service's folder roles in Settings → Accounts manage the inbox and special-use folders.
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
                onSelect: () => void copyText(target.path!),
              },
            ],
          ]
        : []),
    ]
  })

  function setContextMessages(ids: number[]) {
    contextIds.value = ids
  }
  return {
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
  }
}
