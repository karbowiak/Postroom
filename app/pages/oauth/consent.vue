<script setup lang="ts">
const route = useRoute()
const { data, error } = await useFetch('/api/oauth/consent', { query: route.query })
const pending = ref(false)
async function approve() {
  pending.value = true
  try {
    const response = await $fetch('/api/oauth/approve', { method: 'POST', body: route.query })
    window.location.assign(response.redirect)
  } finally {
    pending.value = false
  }
}
</script>
<template>
  <main class="login-page">
    <section class="login-form">
      <div class="brand"><UIcon name="i-lucide-mail" /> Postroom</div>
      <UAlert
        v-if="error"
        color="error"
        title="Invalid connection request"
        description="Return to your MCP client and start connecting again."
      />
      <template v-else>
        <h1>Connect {{ data?.clientName }}?</h1>
        <p class="muted">Allow this client to search and read your indexed mail, calendars and contacts.</p>
        <ul class="permission-list">
          <li>Read mail and attachment metadata</li>
          <li>Read calendars and contacts</li>
          <li>View index and synchronization status</li>
        </ul>
        <p class="muted">This connection cannot send, modify or delete your data.</p>
        <UButton block size="xl" :loading="pending" @click="approve">Allow read access</UButton>
        <UButton to="/" block variant="ghost" color="neutral">Cancel</UButton>
        <small class="muted break-all">Return to {{ data?.redirectUri }}</small>
      </template>
    </section>
  </main>
</template>
