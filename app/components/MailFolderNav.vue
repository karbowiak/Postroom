<script setup lang="ts">
import type { ContextMenuItem } from '@nuxt/ui'
import MailSidebar from './MailSidebar.vue'

defineProps<{
  sidebar: InstanceType<typeof MailSidebar>['$props']
  folderContextItems: ContextMenuItem[][]
  touch?: boolean
  keywords: { keyword: string; count: number }[]
  keywordFilter: string
  pickFolder: (event: MouseEvent) => void
  pressFolder: (event: PointerEvent) => void
  swallowPressClick: (event: MouseEvent) => void
  folderMenuOpen: (open: boolean) => void
  chooseKeyword: (keyword: string) => void
}>()
</script>

<template>
  <div
    :class="['mail-sidebar-context', { 'mail-sidebar-touch': touch }]"
    @contextmenu.capture="pickFolder"
    @pointerdown.capture="touch && pressFolder($event)"
    @click.capture="touch && swallowPressClick($event)"
  >
    <UContextMenu :items="folderContextItems" @update:open="touch && folderMenuOpen($event)">
      <div class="mail-sidebar-body">
        <MailSidebar v-bind="sidebar" />
      </div>
    </UContextMenu>
  </div>
  <details v-if="keywords.length" class="server-keyword-nav">
    <summary>Server keywords</summary>
    <button
      v-for="item in keywords"
      :key="item.keyword"
      :data-server-keyword="touch ? '' : undefined"
      :class="['side-nav-item', { active: keywordFilter === item.keyword }]"
      @click="chooseKeyword(item.keyword)"
    >
      <UIcon name="i-lucide-tag" /><span class="side-nav-name">{{ item.keyword }}</span
      ><span class="side-nav-count">{{ item.count.toLocaleString('en-GB') }}</span>
    </button>
  </details>
  <p v-if="!sidebar.boxes.length" class="side-nav-section">Folders appear after the first connection.</p>
</template>
