<script setup lang="ts">
import { folderTree, type FolderNode, type FolderSource } from '~/utils/folders'
import { droppedMail, isMailDrag } from '~/utils/mail-drag'
import { mailRoles, resolveMailRoles, type MailRole, type MailRoleGroup } from '../../shared/mail-folders'
const props = defineProps<{
  boxes: FolderSource[]
  groups?: MailRoleGroup[]
  total: number
  folder: string
  collection?: string
  queue?: string
  filtered?: boolean
}>()
const emit = defineEmits<{
  folder: [path: string]
  collection: [role: 'sent' | 'junk' | 'trash' | 'archive']
  queue: [queue: 'drafts' | 'outbox']
  /** Mail dropped on a folder (path) or on a standard mailbox (role). */
  drop: [target: { path?: string; role?: MailRole }, ids: number[]]
  newFolder: []
}>()
/** Standard mailboxes that accept dropped mail; Sent, Drafts and Outbox do not. */
const dropRoles: MailRole[] = ['junk', 'trash', 'archive']
const dropRole = ref<MailRole | null>(null)
function roleDragOver(event: DragEvent, role: MailRole) {
  if (!isMailDrag(event) || !dropRoles.includes(role)) return
  event.preventDefault()
  event.dataTransfer!.dropEffect = 'move'
  dropRole.value = role
}
function roleDrop(event: DragEvent, role: MailRole) {
  dropRole.value = null
  const ids = droppedMail(event)
  if (ids.length && dropRoles.includes(role)) emit('drop', { role }, ids)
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
    (props.collection === group.role ||
      props.queue === group.role ||
      (!props.collection && !props.queue && group.paths.includes(props.folder)))
  )
}
function choose(role: MailRole) {
  if (role === 'drafts' || role === 'outbox') emit('queue', role)
  else emit('collection', role)
}
</script>
<template>
  <FolderTree
    :nodes="tree.filter(node => node.path.toLowerCase() === 'inbox')"
    :active="filtered || collection || queue ? '' : folder"
    @select="emit('folder', $event)"
    @drop="(path, ids) => emit('drop', { path }, ids)"
  />
  <div class="folder-tree-row">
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
    <li v-for="role in mailRoles" :key="role">
      <template v-for="group in groups.filter(group => group.role === role)" :key="group.role"
        ><div class="folder-tree-row">
          <button
            v-if="children(group).length"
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
            @dragover="roleDragOver($event, role)"
            @dragleave="dropRole = null"
            @drop.prevent="roleDrop($event, role)"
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
          :active="folder"
          :depth="1"
          @select="emit('folder', $event)"
          @drop="(path, ids) => emit('drop', { path }, ids)"
      /></template>
    </li>
  </ul>
  <div class="side-nav-section folder-section-heading">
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
    :active="filtered || collection || queue ? '' : folder"
    @select="emit('folder', $event)"
    @drop="(path, ids) => emit('drop', { path }, ids)"
  />
  <slot />
</template>

<style scoped>
.folder-section-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-block: 0;
}
</style>
