<script setup lang="ts">
import { useNative, useNativeUpdateRequest } from '../composables/useNative'
import { useEdgeDrawer } from '../composables/useEdgeDrawer'

type Destination = { id: string; label: string; icon: string; to: string }
const props = defineProps<{
  active: string
  title?: string
  primary: Destination[]
  secondary: Destination[]
  backLabel?: string
  account?: string
}>()
const emit = defineEmits<{ back: []; signOut: [] }>()
const open = ref(false)
const native = useNative()
const updateRequest = useNativeUpdateRequest()
const toast = useToast()
const route = useRoute()
// The drawer exists below the desktop layout, where the menu button shows.
const { dragged } = useEdgeDrawer(
  open,
  () => window.matchMedia('(width <= 1179px)').matches,
  canOpen => native.setEdgeSwipe(canOpen),
)
async function changeServer() {
  try {
    await native.changeServer()
    open.value = false
  } catch {
    toast.add({ title: 'Could not open server settings', color: 'error' })
  }
}
function checkForUpdates() {
  open.value = false
  updateRequest.value++
}
watch(
  () => route.fullPath,
  () => {
    open.value = false
  },
)
function chooseMailbox(event: MouseEvent) {
  if (
    event.target instanceof Element &&
    event.target.closest('[data-folder-path], [data-folder-role], [data-mailbox-all], [data-server-keyword]')
  ) {
    open.value = false
  }
}
defineExpose({
  show: () => {
    open.value = true
  },
})
</script>
<template>
  <header
    :class="['topbar', 'adaptive-topbar', { 'mobile-reading': !!backLabel }]"
    data-tauri-drag-region="deep"
  >
    <div class="topbar-start">
      <UButton
        v-if="backLabel"
        class="mobile-reader-back"
        icon="i-lucide-arrow-left"
        variant="ghost"
        color="neutral"
        :aria-label="backLabel"
        :title="backLabel"
        @click="emit('back')"
      />
      <USlideover
        v-model:open="open"
        side="left"
        title="Navigation"
        description="Switch pages or choose a mailbox."
        :ui="{
          content: dragged ? 'workspace-navigation-drawer is-dragged' : 'workspace-navigation-drawer',
          body: 'workspace-navigation-body',
          footer: 'workspace-navigation-footer',
          header: 'workspace-navigation-header',
          close: 'workspace-navigation-close',
          description: 'sr-only',
          overlay: 'postroom-modal-backdrop workspace-navigation-scrim',
        }"
      >
        <UButton
          class="navigation-menu-trigger"
          icon="i-lucide-menu"
          color="neutral"
          variant="ghost"
          :aria-label="active === 'mail' ? 'Open navigation and folders' : 'Open navigation'"
        />
        <template #body>
          <nav class="drawer-app-links" aria-label="Main navigation">
            <NuxtLink
              v-for="item in primary"
              :key="item.id"
              :to="item.to"
              :class="['side-nav-item', { active: active === item.id }]"
              :aria-current="active === item.id ? 'page' : undefined"
              @click="open = false"
              ><UIcon :name="item.icon" /><span>{{ item.label }}</span></NuxtLink
            >
          </nav>
          <section
            v-if="$slots.folders"
            class="drawer-mailboxes"
            aria-label="Mail folders"
            @click="chooseMailbox"
          >
            <h2 class="side-nav-section">Mailboxes</h2>
            <slot name="folders" />
          </section>
          <nav class="drawer-app-links drawer-secondary-links" aria-label="Application">
            <NuxtLink
              v-for="item in secondary"
              :key="item.id"
              :to="item.to"
              :class="['side-nav-item', { active: active === item.id }]"
              :aria-current="active === item.id ? 'page' : undefined"
              @click="open = false"
              ><UIcon :name="item.icon" /><span>{{ item.label }}</span></NuxtLink
            >
            <button
              v-if="native.canChangeServerFromWorkspace"
              type="button"
              class="side-nav-item"
              @click="changeServer"
            >
              <UIcon name="i-lucide-server" /><span>Change server</span>
            </button>
            <button v-if="native.updates" type="button" class="side-nav-item" @click="checkForUpdates">
              <UIcon name="i-lucide-refresh-cw" /><span>Check for updates</span>
            </button>
          </nav>
        </template>
        <template #footer
          ><span class="drawer-account">{{ account }}</span
          ><UColorModeButton /><UButton
            icon="i-lucide-log-out"
            variant="ghost"
            color="neutral"
            aria-label="Sign out"
            @click="emit('signOut')"
        /></template>
      </USlideover>
      <h1 class="mobile-page-title">{{ title }}</h1>
      <nav class="primary-nav" aria-label="Mail, calendar and contacts">
        <NuxtLink
          v-for="item in primary"
          :key="item.id"
          :to="item.to"
          :class="['nav-link', { active: active === item.id }]"
          :aria-current="active === item.id ? 'page' : undefined"
          ><UIcon :name="item.icon" />{{ item.label }}</NuxtLink
        >
      </nav>
    </div>
    <slot name="search" />
    <div class="mobile-navigation-actions"><slot name="mobile-actions" /></div>
    <nav class="secondary-nav" aria-label="Application">
      <NuxtLink
        v-for="item in secondary"
        :key="item.id"
        :to="item.to"
        :class="['nav-link', { active: active === item.id }]"
        :aria-current="active === item.id ? 'page' : undefined"
        :aria-label="item.label"
        ><UIcon :name="item.icon" /><span class="nav-label">{{ item.label }}</span></NuxtLink
      >
      <UColorModeButton /><UButton
        icon="i-lucide-log-out"
        aria-label="Sign out"
        variant="ghost"
        color="neutral"
        @click="emit('signOut')"
      />
    </nav>
    <DesktopTitleBar />
  </header>
  <nav class="mobile-app-tabs" aria-label="Mail, calendar and contacts">
    <NuxtLink
      v-for="item in props.primary"
      :key="item.id"
      :to="item.to"
      :class="['mobile-app-tab', { active: active === item.id }]"
      :aria-current="active === item.id ? 'page' : undefined"
      ><UIcon :name="item.icon" /><span>{{ item.label }}</span></NuxtLink
    >
  </nav>
</template>
