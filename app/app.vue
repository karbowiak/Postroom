<script setup lang="ts">
usePageMetadata()
const route = useRoute()
</script>

<template>
  <UApp>
    <DesktopTitleBar v-if="route.meta.key !== 'workspace'" floating />
    <NuxtPage />
    <NativeUpdateDialog />
  </UApp>
</template>
