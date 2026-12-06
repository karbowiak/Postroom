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
  <UApp>
    <DesktopTitleBar v-if="route.meta.key !== 'workspace'" floating />
    <NuxtPage />
    <NativeUpdateDialog />
  </UApp>
</template>
