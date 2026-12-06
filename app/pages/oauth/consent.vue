<script setup lang="ts">
import { requestErrorMessage } from '~/utils/request-error'
const route = useRoute()
const { data, error } = await useFetch('/api/oauth/consent', { query: route.query })
const pending = ref(false)
const grantedScopes = ref<string[]>(data.value?.scopes.filter(scope => scope.endsWith('.read')) || [])
const failure = ref('')
const scopeLabels: Record<string, string> = {
  'mail.read': 'Read mail, drafts and message source',
  'calendar.read': 'Read calendars and events',
  'contacts.read': 'Read contacts',
  'mail.write': 'Change read state, flags, labels, folders and drafts',
  'mail.send': 'Send email to recipients and cancel queued sends',
  'calendar.write': 'Create/change/delete calendars, events and tasks; invite attendees and share calendars',
  'contacts.write': 'Create/change/delete/merge contacts and manage address books, groups and sharing',
}
async function approve() {
  pending.value = true
  try {
    const response = await $fetch('/api/oauth/approve', {
      method: 'POST',
      body: { ...route.query, grantedScopes: grantedScopes.value },
    })
    window.location.assign(response.redirect)
  } catch (e) {
    failure.value = requestErrorMessage(e, 'Could not authorize this client. Try again.')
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
      <template v-else-if="data?.mcpEnabled === false">
        <UAlert
          color="warning"
          title="MCP access is off"
          description="Turn it on in Postroom to connect this client."
        />
        <UButton to="/connect" block variant="soft">Open MCP settings</UButton>
      </template>
      <template v-else>
        <h1>Connect {{ data?.clientName }}?</h1>
        <p class="muted">Select the permissions you want to grant this client.</p>
        <div class="permission-list">
          <UCheckbox
            v-for="scope in data?.scopes"
            :key="scope"
            :model-value="grantedScopes.includes(scope)"
            :label="scopeLabels[scope] || scope"
            @update:model-value="
              checked =>
                (grantedScopes = checked
                  ? [...grantedScopes, scope]
                  : grantedScopes.filter(value => value !== scope))
            "
          />
        </div>
        <p class="muted">
          Read and write tools are labelled separately. Your MCP client decides when to ask for confirmation;
          these permissions set the maximum access.
        </p>
        <UAlert v-if="failure" color="error" :description="failure" />
        <UButton block size="xl" :loading="pending" :disabled="!grantedScopes.length" @click="approve"
          >Allow selected access</UButton
        >
        <UButton to="/" block variant="ghost" color="neutral">Cancel</UButton>
        <small class="muted break-all">Return to {{ data?.redirectUri }}</small>
      </template>
    </section>
  </main>
</template>
