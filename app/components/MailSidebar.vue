<script setup lang="ts">
import { folderTree, type FolderNode, type FolderSource } from '~/utils/folders'
import { mailDrag } from '~/utils/mail-drag'
import { useDropTarget } from '~/composables/useDropTarget'
import { mailRoles, resolveMailRoles, type MailRole, type MailRoleGroup } from '../../shared/mail-folders'
type AccountBox = FolderSource & { mail_account_id?: number | null }
type MailAccountSection = { id: number; label: string; collections: MailRoleGroup[] }
const props = defineProps<{
  boxes: AccountBox[]
  groups?: MailRoleGroup[]
  total: number
  folder: string
  collection?: string
  queue?: string
  /** The Files view is open. */
  files?: boolean
  filtered?: boolean
  /** Several accounts: unified mailboxes first, then a section per account (Apple Mail style). */
  accounts?: MailAccountSection[]
  /** The account the open folder belongs to; none for the unified mailboxes. */
  mailAccount?: number
  /** Set when this sidebar renders one account's section. */
  section?: number
}>()
const emit = defineEmits<{
  folder: [path: string, mailAccountId?: number]
  collection: [role: 'sent' | 'junk' | 'trash' | 'archive', mailAccountId?: number]
  queue: [queue: 'drafts' | 'outbox']
  files: []
  /** Mail dropped on a folder (path) or on a standard mailbox (role), within an account when given. */
  drop: [target: { path?: string; role?: MailRole; mailAccountId?: number }, ids: number[]]
  newFolder: [mailAccountId?: number]
}>()
const accountLabel = computed(
  () => props.accounts?.find(item => item.id === props.section)?.label || 'this account',
)
const sections = computed(() => (!props.section && (props.accounts?.length || 0) > 1 ? props.accounts! : []))
const sectionBoxes = (id: number) => props.boxes.filter(box => box.mail_account_id === id)
const unifiedInbox = computed(() =>
  props.boxes
    .filter(box => box.path.toLowerCase() === 'inbox')
    .reduce((sum, box) => sum + (box.unread || 0), 0),
)
/** Unified mailboxes are active only without an account; a section only for its own account. */
const here = computed(() => (props.section ? props.mailAccount === props.section : !props.mailAccount))
const openFolder = computed(() => (here.value ? props.folder : ''))
/** A section offers its own special mailboxes; Drafts and Outbox stay unified. */
const shownRoles = computed(() =>
  props.section ? mailRoles.filter(role => role !== 'drafts' && role !== 'outbox') : mailRoles,
)
/** Standard mailboxes that accept dropped mail; Sent, Drafts and Outbox do not. */
const dropRoles: MailRole[] = ['junk', 'trash', 'archive']
const { target: dropRole, over, leave, drop: acceptDrop } = useDropTarget<MailRole, number[]>(mailDrag)
function roleDrop(event: DragEvent, role: MailRole) {
  acceptDrop(
    event,
    ids => {
      if (ids.length) emit('drop', { role, mailAccountId: props.section }, ids)
    },
    dropRoles.includes(role),
  )
}
const expanded = ref<Record<string, boolean>>({})
const tree = computed(() => folderTree(props.boxes))
const groups = computed(() => props.groups || resolveMailRoles(props.boxes))
const looks: Record<MailRole, { icon: string; tone: string }> = {
  drafts: { icon: 'i-lucide-file-pen', tone: 'amber' },
  outbox: { icon: 'i-lucide-send-horizontal', tone: 'blue' },
  sent: { icon: 'i-lucide-send', tone: 'sky' },
  junk: { icon: 'i-lucide-shield-alert', tone: 'rose' },
  trash: { icon: 'i-lucide-trash-2', tone: 'rose' },
  archive: { icon: 'i-lucide-archive', tone: 'violet' },
}
function find(nodes: FolderNode[], path: string): FolderNode | undefined {
  for (const node of nodes) {
    if (node.path === path) return node
    const nested = find(node.children, path)
    if (nested) return nested
  }
}
function children(group: MailRoleGroup) {
  return group.paths.flatMap(path => find(tree.value, path)?.children || [])
}
const specialPaths = computed(() => new Set(groups.value.flatMap(group => group.paths)))
function ordinary(nodes: FolderNode[]): FolderNode[] {
  return nodes
    .filter(node => node.path.toLowerCase() !== 'inbox' && !specialPaths.value.has(node.path))
    .map(node => ({ ...node, children: ordinary(node.children) }))
    .filter(node => (node.selectable !== false && node.selectable !== 0) || node.children.length)
}
const otherFolders = computed(() => ordinary(tree.value))
watch(
  [() => props.folder, () => JSON.stringify(groups.value.map(group => group.paths))],
  () => {
    for (const group of groups.value) {
      if (
        group.paths.some(path =>
          props.folder.startsWith(path + (props.boxes.find(box => box.path === path)?.delimiter || '/')),
        )
      ) {
        expanded.value[group.role] = true
      }
    }
  },
  { immediate: true },
)
function active(group: MailRoleGroup) {
  return (
    !props.filtered &&
    (props.queue === group.role ||
      (here.value &&
        (props.collection === group.role ||
          (!props.collection && !props.queue && group.paths.includes(props.folder)))))
  )
}
function choose(role: MailRole) {
  if (role === 'drafts' || role === 'outbox') emit('queue', role)
  else emit('collection', role, props.section)
}
const selectFolder = (path: string) => emit('folder', path, props.section)
const dropFolder = (path: string, ids: number[]) => emit('drop', { path, mailAccountId: props.section }, ids)
</script>
<template>
  <template v-if="sections.length">
    <div class="folder-tree-row">
      <span class="folder-disclosure-spacer" /><button
        data-mailbox-inbox
        :class="[
          'side-nav-item',
          'tone-emerald',
          { active: !filtered && !mailAccount && !collection && !queue && folder.toLowerCase() === 'inbox' },
        ]"
        @click="emit('folder', 'INBOX')"
      >
        <UIcon name="i-lucide-inbox" /><span class="side-nav-name">Inbox</span
        ><span v-if="unifiedInbox" class="side-nav-count">{{ unifiedInbox.toLocaleString('en-GB') }}</span>
      </button>
    </div>
  </template>
  <div v-else-if="section" class="side-nav-section folder-section-heading">
    <span><slot name="heading" /></span
    ><UButton
      icon="i-lucide-folder-plus"
      variant="ghost"
      color="neutral"
      size="xs"
      :aria-label="`New folder in ${accountLabel}`"
      title="New folder"
      @click="emit('newFolder', section)"
    />
  </div>
  <FolderTree
    v-if="!sections.length"
    :nodes="tree.filter(node => node.path.toLowerCase() === 'inbox')"
    :active="filtered || collection || queue ? '' : openFolder"
    @select="selectFolder"
    @drop="dropFolder"
  />
  <div v-if="!section" class="folder-tree-row">
    <span class="folder-disclosure-spacer" /><button
      data-mailbox-all
      :class="['side-nav-item', 'tone-blue', { active: !filtered && !folder && !collection && !queue }]"
      @click="emit('folder', '')"
    >
      <UIcon name="i-lucide-mails" /><span class="side-nav-name">All mail</span
      ><span class="side-nav-count">{{ total.toLocaleString('en-GB') }}</span>
    </button>
  </div>
  <ul class="folder-tree" aria-label="Standard mailboxes">
    <li v-for="role in shownRoles" :key="role">
      <template
        v-for="group in groups.filter(group => group.role === role && (!section || group.paths.length))"
        :key="group.role"
        ><div class="folder-tree-row">
          <button
            v-if="!sections.length && children(group).length"
            class="folder-disclosure"
            :aria-expanded="!!expanded[role]"
            :aria-label="`${expanded[role] ? 'Collapse' : 'Expand'} ${group.label}`"
            @click="expanded[role] = !expanded[role]"
          >
            <UIcon :name="expanded[role] ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" /></button
          ><span v-else class="folder-disclosure-spacer" /><button
            :class="[
              'side-nav-item',
              `tone-${looks[role].tone}`,
              { active: active(group), 'drop-target': dropRole === role },
            ]"
            :data-folder-role="role"
            :aria-current="active(group) ? 'page' : undefined"
            :title="group.paths.join(', ') || group.label"
            @dragover="sections.length ? undefined : over($event, role, dropRoles.includes(role))"
            @dragleave="leave"
            @drop="sections.length ? undefined : roleDrop($event, role)"
            @click="choose(role)"
          >
            <UIcon :name="looks[role].icon" /><span class="side-nav-name">{{ group.label }}</span
            ><span
              v-if="['drafts', 'outbox', 'sent', 'archive'].includes(role) ? group.count : group.unread"
              class="side-nav-count"
              >{{
                (['drafts', 'outbox', 'sent', 'archive'].includes(role)
                  ? group.count
                  : group.unread
                ).toLocaleString('en-GB')
              }}</span
            >
          </button>
        </div>
        <FolderTree
          v-if="expanded[role]"
          :nodes="children(group)"
          :active="openFolder"
          :depth="1"
          @select="selectFolder"
          @drop="dropFolder"
      /></template>
    </li>
  </ul>
  <div v-if="!section" class="folder-tree-row">
    <span class="folder-disclosure-spacer" /><button
      data-mailbox-files
      :class="['side-nav-item', 'tone-emerald', { active: files }]"
      :aria-current="files ? 'page' : undefined"
      title="Attachments in all your mail"
      @click="emit('files')"
    >
      <UIcon name="i-lucide-paperclip" /><span class="side-nav-name">Files</span>
    </button>
  </div>
  <template v-if="sections.length">
    <section
      v-for="account in sections"
      :key="account.id"
      class="mail-account-section"
      :data-mail-account="account.id"
      :aria-label="account.label"
    >
      <MailSidebar
        :boxes="sectionBoxes(account.id)"
        :groups="account.collections"
        :total="0"
        :folder="folder"
        :collection="collection"
        :queue="queue"
        :filtered="filtered"
        :accounts="sections"
        :mail-account="mailAccount"
        :section="account.id"
        @folder="(path, id) => emit('folder', path, id)"
        @collection="(role, id) => emit('collection', role, id)"
        @queue="emit('queue', $event)"
        @drop="(target, ids) => emit('drop', target, ids)"
        @new-folder="emit('newFolder', $event)"
      >
        <template #heading>{{ account.label }}</template>
      </MailSidebar>
    </section>
  </template>
  <template v-else>
    <div v-if="!section" class="side-nav-section folder-section-heading">
      <span>Folders</span
      ><UButton
        icon="i-lucide-folder-plus"
        variant="ghost"
        color="neutral"
        size="xs"
        aria-label="New folder"
        title="New folder"
        @click="emit('newFolder')"
      />
    </div>
    <FolderTree
      v-if="otherFolders.length"
      :nodes="otherFolders"
      :active="filtered || collection || queue ? '' : openFolder"
      @select="selectFolder"
      @drop="dropFolder"
    />
  </template>
  <slot />
</template>

<style scoped>
.mail-account-section {
  margin-top: 0.75rem;
}

.folder-section-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-block: 0;
}
</style>
