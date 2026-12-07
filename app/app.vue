<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue'
import { useNative } from './composables/useNative'

usePageMetadata()
const route = useRoute()
const native = useNative()
const toast = useToast()
let stopExternalLinks: (() => void) | undefined
onMounted(() => {
  stopExternalLinks = native.listenForExternalLinks(() => {
    toast.add({ title: 'Could not open this link in your browser', color: 'error' })
  })
})
onBeforeUnmount(() => stopExternalLinks?.())
</script>

<template>
  <!-- Toasts stack behind the newest one and fan out on hover; at most three exist at once. They sit
       at the bottom centre, clear of the compose button and the status bar. -->
  <UApp :toaster="{ position: 'bottom-center', expand: false, max: 3, class: 'postroom-toaster' }">
    <DesktopTitleBar v-if="route.meta.key !== 'workspace'" floating />
    <NuxtPage />
    <NativeUpdateDialog />
  </UApp>
</template>
