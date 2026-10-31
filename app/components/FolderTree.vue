<script setup lang="ts">
import type { FolderNode } from '~/utils/folders'
import { droppedMail, isMailDrag } from '~/utils/mail-drag'
const props = withDefaults(defineProps<{ nodes: FolderNode[]; active: string; depth?: number }>(), {
  depth: 0,
})
const emit = defineEmits<{ select: [path: string]; drop: [path: string, ids: number[]] }>()
const expanded = ref<Record<string, boolean>>({})
const dropPath = ref('')
function selectable(node: FolderNode) {
  return node.selectable !== false && node.selectable !== 0
}
function dragOver(event: DragEvent, node: FolderNode) {
  if (!isMailDrag(event) || !selectable(node)) return
  event.preventDefault()
  event.dataTransfer!.dropEffect = 'move'
  dropPath.value = node.path
}
function drop(event: DragEvent, node: FolderNode) {
  dropPath.value = ''
  const ids = droppedMail(event)
  if (ids.length && selectable(node)) emit('drop', node.path, ids)
}
watch(
  () => props.active,
  active => {
    for (const node of props.nodes) {
      if (active.startsWith(node.path + (node.delimiter || '/'))) expanded.value[node.path] = true
    }
  },
  { immediate: true },
)
function look(path: string) {
  if (/inbox/i.test(path)) return { icon: 'i-lucide-inbox', tone: 'emerald' }
  if (/archive/i.test(path)) return { icon: 'i-lucide-archive', tone: 'violet' }
  if (/sent/i.test(path)) return { icon: 'i-lucide-send', tone: 'sky' }
  if (/draft/i.test(path)) return { icon: 'i-lucide-file-pen', tone: 'amber' }
  if (/trash|deleted|bin|spam|junk/i.test(path)) return { icon: 'i-lucide-trash-2', tone: 'rose' }
  return { icon: 'i-lucide-folder', tone: 'neutral' }
}
</script>
<template>
  <ul class="folder-tree">
    <li v-for="node in nodes" :key="node.path">
      <div class="folder-tree-row" :style="{ '--folder-depth': depth }">
        <button
          v-if="node.children.length"
          class="folder-disclosure"
          :aria-label="`${expanded[node.path] ? 'Collapse' : 'Expand'} ${node.name}`"
          :aria-expanded="!!expanded[node.path]"
          @click="expanded[node.path] = !expanded[node.path]"
        >
          <UIcon :name="expanded[node.path] ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" />
        </button>
        <span v-else class="folder-disclosure-spacer" />
        <button
          :class="[
            'side-nav-item',
            `tone-${look(node.path).tone}`,
            { active: active === node.path, 'drop-target': dropPath === node.path },
          ]"
          :title="node.path"
          :data-folder-path="node.path"
          :aria-current="active === node.path ? 'page' : undefined"
          @dragover="dragOver($event, node)"
          @dragleave="dropPath = ''"
          @drop.prevent="drop($event, node)"
          @click="
            node.selectable === false || node.selectable === 0
              ? (expanded[node.path] = !expanded[node.path])
              : emit('select', node.path)
          "
        >
          <UIcon :name="look(node.path).icon" /><span class="side-nav-name">{{
            node.path.toLowerCase() === 'inbox' ? 'Inbox' : node.name.split(node.delimiter || '/').at(-1)
          }}</span
          ><span
            v-if="node.selectable !== false && node.selectable !== 0 && (node.unread ?? node.indexed) > 0"
            class="side-nav-count"
            :title="
              node.unread == null
                ? `${node.indexed} cached messages`
                : `${node.unread} unread · ${node.indexed} cached messages`
            "
            >{{ (node.unread ?? node.indexed).toLocaleString('en-GB') }}</span
          >
        </button>
      </div>
      <FolderTree
        v-if="expanded[node.path] && node.children.length"
        :nodes="node.children"
        :active="active"
        :depth="depth + 1"
        @select="emit('select', $event)"
        @drop="(path, ids) => emit('drop', path, ids)"
      />
    </li>
  </ul>
</template>
