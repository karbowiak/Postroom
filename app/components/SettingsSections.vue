<script setup lang="ts">
const tabs = [
  { label: 'Connections', value: 'connections', icon: 'i-lucide-plug' },
  { label: 'AI & search', value: 'ai', icon: 'i-lucide-brain-circuit' },
  { label: 'Tags & bundles', value: 'tags', icon: 'i-lucide-tags' },
  { label: 'General', value: 'general', icon: 'i-lucide-sliders-horizontal' },
]
const route = useRoute()
const router = useRouter()
const active = computed({
  get: () =>
    tabs.some(tab => tab.value === route.query.section) ? String(route.query.section) : 'connections',
  set: section => {
    void router.replace({ query: { ...route.query, section } })
  },
})
</script>
<template>
  <div class="settings-sections">
    <UTabs v-model="active" :items="tabs" :content="false" variant="link" aria-label="Settings sections" />
    <div v-show="active === 'connections'" class="settings-section"><slot name="connections" /></div>
    <div v-show="active === 'ai'" class="settings-section"><slot name="ai" /></div>
    <div v-show="active === 'tags'" class="settings-section"><slot name="tags" /></div>
    <div v-show="active === 'general'" class="settings-section"><slot name="general" /></div>
  </div>
</template>
