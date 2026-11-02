<script setup lang="ts">
import { connectedProviders, type ConnectedProvider } from '../../shared/connected-accounts'
import { requestErrorMessage } from '~/utils/request-error'

/** A well-known provider: just an address and an app password; the servers are filled in. */
const props = defineProps<{
  provider: Extract<ConnectedProvider, 'icloud' | 'fastmail' | 'gmail' | 'yahoo'>
}>()
const emit = defineEmits<{ saved: []; cancel: [] }>()
const preset = computed(() => connectedProviders[props.provider])
const offered = computed(() =>
  (
    [
      ['mail', 'Mail', !!preset.value.imap],
      ['calendars', 'Calendars', !!preset.value.caldav],
      ['contacts', 'Contacts', !!preset.value.carddav],
    ] as const
  ).filter(([, , available]) => available),
)
const draft = reactive({ label: '', email: '', password: '' })
const services = reactive<Record<string, boolean>>({ mail: true, calendars: true, contacts: true })
const busy = ref(false)
const error = ref('')
async function save() {
  busy.value = true
  error.value = ''
  try {
    await $fetch('/api/settings/accounts', {
      method: 'POST',
      body: {
        provider: props.provider,
        ...draft,
        services: offered.value.map(([value]) => value).filter(value => services[value]),
      },
    })
    emit('saved')
  } catch (caught) {
    error.value = requestErrorMessage(caught, `Could not connect ${preset.value.label}.`)
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <form class="service-form settings-form" @submit.prevent="save">
    <p v-if="preset.note" class="settings-note muted">
      {{ preset.note }}
      <a
        v-if="preset.appPasswords"
        class="preset-link"
        :href="preset.appPasswords"
        target="_blank"
        rel="noopener noreferrer"
        >Create an app password</a
      >
    </p>
    <div class="settings-form-grid">
      <UFormField label="Email address"
        ><UInput v-model="draft.email" type="email" autocomplete="email" required class="w-full"
      /></UFormField>
      <UFormField label="App password"
        ><UInput v-model="draft.password" type="password" autocomplete="new-password" required class="w-full"
      /></UFormField>
    </div>
    <UFormField label="Name" help="How it appears in Postroom, e.g. Personal."
      ><UInput v-model="draft.label" maxlength="100" :placeholder="preset.label" class="w-full"
    /></UFormField>
    <div v-if="offered.length > 1" class="service-choices" role="group" aria-label="What to connect">
      <UCheckbox v-for="[value, label] in offered" :key="value" v-model="services[value]" :label="label" />
    </div>
    <UAlert v-if="error" color="error" variant="soft" :description="error" />
    <div class="settings-actions">
      <UButton type="submit" :loading="busy">Connect {{ preset.label }}</UButton>
      <UButton variant="ghost" color="neutral" @click="emit('cancel')">Cancel</UButton>
    </div>
  </form>
</template>

<style scoped>
.preset-link {
  color: var(--accent);
  text-decoration: underline;
}
</style>
