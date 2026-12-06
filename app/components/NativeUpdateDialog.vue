<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useNative, useNativeUpdateRequest } from '../composables/useNative'
import {
  androidReleasePage,
  androidReleasesPage,
  androidUpdateInterval,
  type AndroidRelease,
  type UpdateProgress,
} from '../utils/native/update-release'

const native = useNative()
const request = useNativeUpdateRequest()
const toast = useToast()
const open = ref(false)
const release = ref<AndroidRelease>()
const progress = ref<UpdateProgress | null>(null)
const saving = ref(false)
const busy = computed(() => saving.value || progress.value !== null)
const notes = computed(() => release.value?.notes.replace(/^#{1,6} +/gm, '').replace(/^- /gm, '• '))
const stages = {
  downloading: 'Downloading the update…',
  verifying: 'Verifying the update…',
  permission: 'Allow installs from Postroom in Android settings, then return here.',
  installer: 'Confirm the update in Android.',
} satisfies Record<UpdateProgress['stage'], string>

let lastOffered: string | undefined
let check: ReturnType<NonNullable<typeof native.updates>['check']> | undefined
let timer: ReturnType<typeof setInterval> | undefined

function showCheckError() {
  toast.add({
    title: 'Could not check for updates',
    color: 'error',
    actions: [{ label: 'Open releases', onClick: () => void native.openExternal(androidReleasesPage) }],
  })
}

function focusLater(event: Event) {
  const later = document.getElementById('native-update-later')
  if (!later) return
  event.preventDefault()
  later.focus()
}

async function checkForUpdate(manual = false) {
  if (!native.updates || busy.value) return
  try {
    check ??= native.updates.check().finally(() => {
      check = undefined
    })
    const update = await check
    if (!update) {
      if (manual) toast.add({ title: 'No newer stable version found' })
      return
    }
    if (!manual && (update.skipped || lastOffered === update.release.version)) return
    if (busy.value) return
    lastOffered = update.release.version
    release.value = update.release
    open.value = true
  } catch {
    if (manual) showCheckError()
  }
}

async function skip() {
  if (!native.updates || !release.value || busy.value) return
  saving.value = true
  try {
    await native.updates.skip(release.value)
    open.value = false
  } catch {
    toast.add({ title: 'Could not skip this version', color: 'error' })
  } finally {
    saving.value = false
  }
}

async function install() {
  if (!native.updates || !release.value || busy.value) return
  progress.value = { stage: 'downloading', percent: null }
  try {
    const outcome = await native.updates.install(release.value, value => {
      progress.value = value
    })
    if (outcome !== 'cancelled') open.value = false
  } catch {
    toast.add({ title: 'Could not open the release page', color: 'error' })
  } finally {
    progress.value = null
  }
}

function checkWhenVisible() {
  if (document.visibilityState === 'visible') void checkForUpdate()
}

watch(request, () => void checkForUpdate(true))
onMounted(() => {
  if (!native.updates) return
  void checkForUpdate()
  timer = setInterval(checkWhenVisible, androidUpdateInterval)
  document.addEventListener('visibilitychange', checkWhenVisible)
})
onUnmounted(() => {
  clearInterval(timer)
  document.removeEventListener('visibilitychange', checkWhenVisible)
})
</script>

<template>
  <PostroomModal
    v-if="release"
    v-model:open="open"
    :title="`Postroom ${release.version} is available`"
    description="Android will ask you to confirm the installation."
    :close="false"
    :close-on-outside="false"
    :dismissible="!busy"
    :content="{ onOpenAutoFocus: focusLater }"
    :ui="{ footer: 'flex flex-wrap justify-end gap-2' }"
  >
    <template #body>
      <div class="space-y-4">
        <p v-if="notes" class="max-h-[45dvh] overflow-y-auto whitespace-pre-wrap wrap-anywhere">
          {{ notes }}
        </p>
        <a
          :href="androidReleasePage(release.tag)"
          target="_blank"
          rel="noopener noreferrer"
          class="text-primary underline"
          >View release on GitHub</a
        >
        <div v-if="progress" class="space-y-2">
          <p role="status">{{ stages[progress.stage] }}</p>
          <UProgress
            v-if="progress.stage === 'downloading'"
            :model-value="progress.percent"
            :max="100"
            :status="progress.percent !== null"
            :get-value-label="() => 'Update download progress'"
          />
        </div>
      </div>
    </template>
    <template #footer>
      <UButton color="neutral" variant="ghost" :disabled="busy" @click="skip">Skip this version</UButton>
      <UButton
        id="native-update-later"
        color="neutral"
        variant="outline"
        :disabled="busy"
        @click="open = false"
        >Later</UButton
      >
      <UButton :loading="progress !== null" :disabled="busy" @click="install">Update</UButton>
    </template>
  </PostroomModal>
</template>
