<script setup lang="ts">
import { requestErrorMessage } from '~/utils/request-error'
import { consentGroups, redirectHost } from '~/utils/oauth-consent'
const route = useRoute()
const { data, error } = await useFetch('/api/oauth/consent', { query: route.query })
const pending = ref(false)
// Read access is checked by default; changes and sending wait for the user's choice.
const grantedScopes = ref<string[]>(data.value?.scopes.filter(scope => scope.endsWith('.read')) || [])
const failure = ref('')
const groups = computed(() => consentGroups(data.value?.scopes || []))
const returnHost = computed(() => redirectHost(data.value?.redirectUri || ''))
// The form posts these back unchanged, so the server can check the request again.
const requestFields = computed(() =>
  Object.entries(route.query).flatMap(([name, value]) =>
    typeof value === 'string' ? [{ name, value }] : [],
  ),
)

/** With JavaScript the page reports errors in place; without it the browser posts the form. */
async function approve(event: SubmitEvent) {
  event.preventDefault()
  if (!grantedScopes.value.length) {
    failure.value = 'Select at least one permission.'
    return
  }
  pending.value = true
  failure.value = ''
  try {
    const response = await $fetch<{ redirect: string }>('/api/oauth/approve', {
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
    <section class="login-form consent-form">
      <div class="brand">Postroom</div>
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
      <form v-else method="post" action="/api/oauth/approve" class="consent-body" @submit="approve">
        <input
          v-for="field in requestFields"
          :key="field.name"
          type="hidden"
          :name="field.name"
          :value="field.value"
        />
        <h1>Connect {{ data?.clientName }}?</h1>
        <p class="muted">Choose what this client may do.</p>
        <fieldset v-for="group in groups" :key="group.area" class="consent-group">
          <legend class="consent-group-title"><UIcon :name="group.icon" />{{ group.area }}</legend>
          <label v-for="scope in group.scopes" :key="scope.id" :class="['consent-scope', `is-${scope.kind}`]">
            <input
              v-model="grantedScopes"
              class="consent-check"
              type="checkbox"
              name="grantedScopes"
              :value="scope.id"
            />
            <span class="consent-scope-text">
              <span class="consent-scope-label"
                >{{ scope.label
                }}<span v-if="scope.kind !== 'read'" class="consent-badge">{{
                  scope.kind === 'send' ? 'Sends mail' : 'Changes'
                }}</span></span
              >
              <span v-if="scope.note" class="consent-note"
                ><UIcon name="i-lucide-triangle-alert" />{{ scope.note }}</span
              >
            </span>
          </label>
        </fieldset>
        <p class="muted consent-hint">
          Your MCP client decides when to ask you before it acts. These permissions set the most it can do.
        </p>
        <UAlert v-if="failure" color="error" :description="failure" />
        <UButton type="submit" block size="xl" :loading="pending">Allow selected access</UButton>
        <UButton to="/" block variant="ghost" color="neutral">Cancel</UButton>
        <details class="consent-return muted">
          <summary>
            You will return to <strong>{{ returnHost }}</strong>
          </summary>
          <code>{{ data?.redirectUri }}</code>
        </details>
      </form>
    </section>
  </main>
</template>

<style scoped>
/* Unlayered, so these rules also win over the base reset on this sign-in style page. */
.consent-body {
  display: grid;
  gap: 14px;
}

.consent-group {
  display: grid;
  gap: 4px;
  min-width: 0;
  padding: 0;
  margin: 0;
  border: 0;
}

.consent-group-title {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 0;
  margin-bottom: 4px;
  font-size: var(--text-small);
  font-weight: 650;
  color: var(--ui-text-highlighted);
}

.consent-group-title .iconify {
  color: var(--accent);
}

/* The whole row toggles its permission. */
.consent-scope {
  /* Warning text mixed toward the body text, so it stays readable on light backgrounds. */
  --consent-warning: color-mix(in oklab, var(--ui-warning) 70%, var(--ui-text-highlighted));

  display: flex;
  gap: 12px;
  align-items: flex-start;
  min-height: 44px;
  padding: 12px;
  cursor: pointer;
  border: 1px solid var(--line);
  border-radius: var(--radius-row, 10px);
}

.consent-scope:hover {
  background: var(--hover);
}

.consent-scope:has(.consent-check:checked) {
  background: color-mix(in oklab, var(--accent) 10%, transparent);
  border-color: color-mix(in oklab, var(--accent) 45%, transparent);
}

.consent-scope:has(.consent-check:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.consent-scope.is-send {
  border-color: color-mix(in oklab, var(--ui-warning) 55%, transparent);
}

.consent-scope.is-send:has(.consent-check:checked) {
  background: color-mix(in oklab, var(--ui-warning) 12%, transparent);
  border-color: var(--consent-warning);
}

/* A drawn box, so unchecked and checked differ clearly in both schemes. */
.consent-check {
  display: grid;
  flex-shrink: 0;
  place-content: center;
  width: 20px;
  height: 20px;
  margin: 1px 0 0;
  appearance: none;
  cursor: pointer;
  background: var(--ui-bg);
  border: 2px solid color-mix(in oklab, var(--ui-text) 60%, transparent);
  border-radius: 6px;
}

.consent-check::after {
  width: 10px;
  height: 6px;
  margin-top: -2px;
  content: '';
  border-bottom: 2.5px solid #fff;
  border-left: 2.5px solid #fff;
  opacity: 0;
  transform: rotate(-45deg);
}

.consent-check:checked {
  background: var(--accent);
  border-color: var(--accent);
}

.consent-check:checked::after {
  opacity: 1;
}

.consent-check:focus-visible {
  outline: none;
}

.consent-scope-text {
  display: grid;
  gap: 4px;
  min-width: 0;
  font-size: var(--text-body);
  line-height: 20px;
  color: var(--ui-text-highlighted);
}

.consent-badge {
  display: inline-block;
  padding: 0 6px;
  margin-left: 8px;
  font-size: var(--text-label);
  font-weight: 600;
  line-height: 18px;
  vertical-align: 1px;
  color: var(--muted);
  white-space: nowrap;
  background: var(--subtle);
  border-radius: 999px;
}

.is-send .consent-badge {
  color: var(--consent-warning);
  background: color-mix(in oklab, var(--ui-warning) 14%, transparent);
}

.consent-note {
  display: flex;
  gap: 6px;
  align-items: center;
  font-size: var(--text-meta);
  font-weight: 500;
  color: var(--consent-warning);
}

.consent-hint {
  font-size: var(--text-meta);
}

.consent-return {
  font-size: var(--text-meta);
  text-align: center;
}

.consent-return summary {
  cursor: pointer;
}

.consent-return code {
  display: block;
  margin-top: 6px;
  overflow-wrap: anywhere;
}
</style>
