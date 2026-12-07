<script setup lang="ts">
import { computed, ref, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { mailShortcutKey, type MailShortcutKey } from '../../shared/mail-shortcuts'
import {
  mailFrameLink,
  mailtoDraft,
  nativeMailLinksFragment,
  type MailtoDraft,
} from '../../shared/mail-links'
import { requestErrorMessage } from '~/utils/request-error'
import { senderNoticeText } from '~/utils/mail-reporter'
import type { SenderNotice } from '../../shared/mail-reporter'
import { useNative } from '../composables/useNative'
const props = defineProps<{ messageId: number; text: string; withAuthentication?: boolean }>()
const emit = defineEmits<{
  shortcut: [key: MailShortcutKey]
  ready: [id: number]
  composeLink: [draft: MailtoDraft]
  authentication: []
}>()
const native = useNative()
type RenderResult = {
  frameUrl: string | null
  shortcutToken: string | null
  externalCount: number
  failed: number
  senderAddress: string | null
  alwaysAllowed: boolean
  senderVerified: boolean
  senderNotice: SenderNotice | null
  replyAddresses: { from: string; replyTo: string } | null
  externalAllowed: boolean
  fallback: string | null
}
const rendered = ref<RenderResult | null>(null)
const pending = ref(true)
const busy = ref(false)
const error = ref('')
const linkError = ref('')
const textView = ref(false)
const navigated = ref(false)
const frame = ref<HTMLIFrameElement | null>(null)
/** The content height the frame reports; until then the frame keeps its default height. */
const frameHeight = ref<number>()
const frameSource = computed(() => {
  const url = rendered.value?.frameUrl ?? undefined
  return url && native.openMailLinksInSystemBrowser ? url + nativeMailLinksFragment : url
})
// One mail document loads once. A second load of the same frame and document means the
// message navigated its own frame; the page there has no Postroom policy, so it must go.
let loaded: { frame: EventTarget | null; document: string } | null = null
function onFrameLoad(event: Event) {
  const current = rendered.value?.frameUrl || ''
  if (loaded && loaded.frame === event.target && loaded.document === current) {
    navigated.value = true
    return
  }
  loaded = { frame: event.target, document: current }
  emit('ready', props.messageId)
}
function onFrameMessage(event: MessageEvent) {
  const token = rendered.value?.shortcutToken
  const frameWindow = frame.value?.contentWindow
  // Opaque origins all serialize as "null"; source and the current render token
  // identify this frame. Shortcuts also require the frame to have focus.
  if (
    !token ||
    !frameWindow ||
    textView.value ||
    navigated.value ||
    event.source !== frameWindow ||
    event.origin !== 'null'
  ) {
    return
  }
  const data = event.data as { type?: unknown; token?: unknown; height?: unknown } | null
  if (data?.type === 'postroom:mail-height' && data.token === token && typeof data.height === 'number') {
    // Clamp: a message cannot make the reader absurdly tall or collapse it.
    frameHeight.value = Math.min(40000, Math.max(80, Math.round(data.height)))
    return
  }
  const link = mailFrameLink(event, frameWindow, token)
  if (link) {
    const draft = mailtoDraft(link)
    if (draft) {
      emit('composeLink', draft)
    } else if (native.openMailLinksInSystemBrowser && link.protocol !== 'mailto:') {
      linkError.value = ''
      void native.openExternal(link.href).catch(() => {
        linkError.value = 'Could not open this link in your browser.'
      })
    }
    return
  }
  const key = document.activeElement === frame.value ? mailShortcutKey(event.data, token) : null
  if (key) emit('shortcut', key)
}
/** Entries for the reader's ⋯ menu; on a phone they replace the buttons in the header. */
const menuItems = computed(() => {
  const view = rendered.value
  if (!view?.frameUrl || navigated.value) return []
  const items = [
    {
      label: textView.value ? 'Show formatted email' : 'Show text version',
      icon: textView.value ? 'i-lucide-file-image' : 'i-lucide-file-text',
      onSelect: () => void toggleText(),
    },
  ]
  if (view.externalCount && !view.externalAllowed) {
    items.push({
      label: 'Allow external content once',
      icon: 'i-lucide-image',
      onSelect: () => void allowOnce(),
    })
  }
  if (view.externalCount && view.senderAddress) {
    items.push(
      view.alwaysAllowed
        ? {
            label: 'Block sender’s external content',
            icon: 'i-lucide-shield-off',
            onSelect: () => void senderPolicy(false),
          }
        : {
            label: 'Always allow this sender',
            icon: 'i-lucide-shield-check',
            onSelect: () => void senderPolicy(true),
          },
    )
  }
  return items
})
defineExpose({ menuItems })
let stopped = false
let generation = 0
let lastMode: 'default' | 'once' = 'default'
let controller: AbortController | undefined
async function load(external: 'default' | 'once' = 'default') {
  const current = ++generation
  error.value = ''
  linkError.value = ''
  controller?.abort()
  controller = new AbortController()
  try {
    const result = await $fetch<RenderResult>(`/api/mail/${props.messageId}/render`, {
      method: 'POST',
      body: { external },
      signal: controller.signal,
      timeout: 25_000,
      retry: 0,
    })
    if (!stopped && current === generation) {
      frameHeight.value = undefined
      rendered.value = result
      lastMode = external
      return true
    }
  } catch (e) {
    if (!stopped && current === generation && !controller.signal.aborted) {
      error.value = requestErrorMessage(
        e,
        rendered.value?.frameUrl
          ? 'Could not update the email content. Try again.'
          : 'HTML could not be loaded. You can read the text version below.',
      )
    }
  } finally {
    if (!stopped && current === generation) {
      pending.value = false
      if (!rendered.value?.frameUrl) {
        await nextTick()
        emit('ready', props.messageId)
      }
    }
  }
}
async function toggleText() {
  if (!textView.value) {
    textView.value = true
    return
  }
  busy.value = true
  try {
    if (await load(lastMode)) textView.value = false
  } finally {
    busy.value = false
  }
}
async function allowOnce() {
  busy.value = true
  try {
    await load('once')
  } finally {
    busy.value = false
  }
}
async function senderPolicy(allow: boolean) {
  busy.value = true
  error.value = ''
  try {
    const result = await $fetch<{ senderAddress: string; alwaysAllowed: boolean }>(
      `/api/mail/${props.messageId}/sender-policy`,
      { method: 'PUT', body: { allow }, timeout: 10_000, retry: 0 },
    )
    if (stopped) return
    if (rendered.value) rendered.value = { ...rendered.value, ...result }
    // A permissive frame must not outlive the block, even if the blocked render then fails.
    if (!allow && rendered.value?.externalAllowed) {
      rendered.value = { ...rendered.value, frameUrl: null, shortcutToken: null, externalAllowed: false }
      pending.value = true
    }
    if (!allow || !rendered.value?.externalAllowed) await load()
  } catch (e) {
    error.value = requestErrorMessage(e, 'Could not save the sender preference.')
  } finally {
    busy.value = false
  }
}
onMounted(() => {
  window.addEventListener('message', onFrameMessage)
  void load()
})
onBeforeUnmount(() => {
  stopped = true
  controller?.abort()
  window.removeEventListener('message', onFrameMessage)
})
</script>
<template>
  <section class="safe-mail-view" aria-label="Email content" :aria-busy="pending || busy">
    <Teleport v-if="rendered?.frameUrl" :to="`#mail-privacy-${messageId}`" defer
      ><div class="mail-render-controls">
        <div
          v-if="rendered.externalCount && !rendered.externalAllowed"
          class="mail-privacy-notice"
          role="status"
        >
          <UIcon name="i-lucide-shield" /><span class="mail-privacy-label"
            ><span class="privacy-long">External content blocked</span
            ><span class="privacy-short">Content blocked</span></span
          >
          <div class="mail-privacy-actions">
            <UButton
              variant="soft"
              color="neutral"
              size="xs"
              :loading="busy"
              :disabled="busy"
              @click="allowOnce"
              >Allow once</UButton
            ><UButton
              variant="soft"
              size="xs"
              :disabled="!rendered.senderAddress || busy"
              :title="
                rendered.senderAddress
                  ? `Always allow for ${rendered.senderAddress}`
                  : 'One sender address is required'
              "
              @click="senderPolicy(!rendered.alwaysAllowed)"
              >{{ rendered.alwaysAllowed ? 'Block sender' : 'Always allow' }}</UButton
            >
          </div>
          <div v-if="rendered.senderNotice || withAuthentication" class="mail-privacy-reason">
            <p v-if="rendered.senderNotice">
              {{ senderNoticeText[rendered.senderNotice] }} Use Allow once for this message.
            </p>
            <UButton v-if="withAuthentication" variant="link" size="xs" @click="emit('authentication')"
              >Authentication details</UButton
            >
          </div>
        </div>
        <div v-else-if="rendered.externalCount" class="mail-privacy-summary">
          <UIcon name="i-lucide-shield-check" /><span>{{
            rendered.alwaysAllowed && rendered.senderVerified
              ? `External content allowed for ${rendered.senderAddress}`
              : 'External content allowed for this message'
          }}</span
          ><UButton
            v-if="rendered.alwaysAllowed"
            variant="ghost"
            color="neutral"
            size="xs"
            :loading="busy"
            @click="senderPolicy(false)"
            >Block sender</UButton
          ><UButton
            v-else
            variant="ghost"
            color="neutral"
            size="xs"
            :disabled="!rendered.senderAddress || busy"
            @click="senderPolicy(true)"
            >Always allow this sender</UButton
          >
        </div>
        <p v-if="rendered.failed" class="mail-render-note" role="status">
          {{ rendered.failed }} {{ rendered.failed === 1 ? 'resource was' : 'resources were' }} omitted from
          the safe view.
        </p>
        <button
          v-if="!navigated"
          class="mail-text-view-toggle"
          :aria-pressed="textView"
          :disabled="busy"
          @click="toggleText"
        >
          {{ textView ? 'Show formatted email' : 'Show text version' }}
        </button>
      </div></Teleport
    >
    <dl v-if="rendered?.replyAddresses" class="reader-address-details mail-reply-addresses">
      <dt>From</dt>
      <dd>{{ rendered.replyAddresses.from || 'No address' }}</dd>
      <dt>Reply-To</dt>
      <dd>{{ rendered.replyAddresses.replyTo }}</dd>
    </dl>
    <UAlert v-if="error" color="warning" :description="error" class="mail-render-error"
      ><template #actions
        ><UButton variant="soft" color="neutral" @click="load()">Retry</UButton></template
      ></UAlert
    >
    <UAlert v-if="linkError" color="warning" :description="linkError" />
    <!-- CSP permits only our hash-pinned frame bridge. The frame keeps its
         opaque origin; email scripts and access to Postroom's DOM stay blocked. -->
    <iframe
      v-if="rendered?.frameUrl && !textView && !navigated"
      ref="frame"
      :src="frameSource"
      sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
      referrerpolicy="no-referrer"
      credentialless
      title="Formatted email"
      :class="['mail-html-frame', { 'is-sized': frameHeight }]"
      :style="frameHeight ? { height: `${frameHeight}px` } : undefined"
      @load="onFrameLoad"
    />
    <template v-else>
      <p v-if="navigated" class="mail-render-note" role="status">
        This message tried to open another page inside the reader. Showing the text version.
      </p>
      <p v-else-if="rendered?.fallback" class="mail-render-note" role="status">{{ rendered.fallback }}</p>
      <MailMessageBody :text="text" @compose-link="emit('composeLink', $event)" />
    </template>
  </section>
</template>

<style scoped>
.mail-privacy-notice:has(.mail-privacy-reason) {
  flex-wrap: wrap;
}

.mail-privacy-reason {
  flex-basis: 100%;
}

.mail-reply-addresses {
  grid-template-columns: max-content minmax(0, 1fr);
  margin: 0 0 16px;
}

@media (width < 700px) {
  .mail-reply-addresses {
    padding-inline: 16px;
  }
}
</style>
