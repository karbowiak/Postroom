<script setup lang="ts">
const toast = useToast()
const { data, error: loadError } = await useFetch('/api/settings/embeddings')
const draft = ref({
  ...(data.value?.settings || {
    enabled: true,
    baseUrl: 'http://127.0.0.1:11434',
    model: 'postroom-embedding:4k',
    dimensions: 1024,
    batchSize: 16,
    queryPrefix: 'Instruct: Given a search query, retrieve relevant emails.\nQuery: ',
    passagePrefix: '',
  }),
})
const original = ref(JSON.stringify(draft.value))
const busy = ref(false)
const error = ref('')
const changed = computed(() => JSON.stringify(draft.value) !== original.value)
const needsRebuild = computed(() => {
  const prior = JSON.parse(original.value)
  return ['model', 'dimensions', 'queryPrefix', 'passagePrefix'].some(
    key => (draft.value as any)[key] !== prior[key],
  )
})
async function save() {
  busy.value = true
  error.value = ''
  try {
    const result = await $fetch('/api/settings/embeddings', {
      method: 'PUT',
      body: { settings: draft.value, rebuild: needsRebuild.value },
    })
    draft.value = { ...result.settings }
    original.value = JSON.stringify(draft.value)
    toast.add({
      title: result.rebuilt
        ? `Vector index reset · ${result.queued.toLocaleString('en-GB')} chunks queued`
        : 'Embedding settings saved',
    })
    await refreshNuxtData()
  } catch (e: any) {
    error.value = e.data?.message || 'Could not verify the embedding model. Check Ollama and try again.'
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <section aria-labelledby="embedding-heading">
    <div class="settings-section-heading">
      <div>
        <h2 id="embedding-heading" class="sr-only">Semantic search</h2>
        <p class="muted">
          Generate embeddings through Ollama. These use a separate model from classification.
        </p>
      </div>
    </div>
    <UAlert
      v-if="loadError"
      color="error"
      title="Embedding settings could not be loaded"
      description="Refresh this page before editing the configuration."
    />
    <form v-else class="settings-form" @submit.prevent="save">
      <USwitch v-model="draft.enabled" label="Generate embeddings in the background" />
      <div class="settings-form-grid">
        <UFormField label="Ollama address"
          ><UInput v-model="draft.baseUrl" type="url" required class="w-full" /></UFormField
        ><UFormField label="Embedding model"
          ><UInput v-model="draft.model" required class="w-full" /></UFormField
        ><UFormField label="Vector dimensions" help="Must be supported by the selected model."
          ><UInput
            v-model.number="draft.dimensions"
            type="number"
            min="32"
            max="4096"
            required
            class="w-full" /></UFormField
        ><UFormField label="Batch size"
          ><USelect v-model="draft.batchSize" :items="[1, 4, 8, 16, 32]" class="w-full"
        /></UFormField>
      </div>
      <details class="embedding-prefixes">
        <summary>Retrieval instructions</summary>
        <div class="settings-form-grid">
          <UFormField label="Query prefix" help="Qwen3 uses an instruction on queries only."
            ><UTextarea v-model="draft.queryPrefix" :rows="3" maxlength="500" class="w-full" /></UFormField
          ><UFormField label="Document prefix"
            ><UTextarea v-model="draft.passagePrefix" :rows="3" maxlength="500" class="w-full"
          /></UFormField>
        </div>
      </details>
      <UAlert
        v-if="needsRebuild"
        color="warning"
        variant="soft"
        title="Rebuild required"
        description="Saving will clear existing vectors and queue every mail chunk again. Cached mail, tags, calendars and contacts are preserved. Keyword search remains available."
      />
      <UAlert v-if="error" color="error" variant="soft" :description="error" />
      <div class="settings-actions">
        <UButton type="submit" :loading="busy" :disabled="!changed">{{
          needsRebuild ? 'Save & rebuild vectors' : 'Save embedding settings'
        }}</UButton
        ><span class="settings-note muted">The model and dimensions are tested before saving.</span>
      </div>
    </form>
  </section>
</template>
