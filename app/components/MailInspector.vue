<script setup lang="ts">
import { tablistKeys } from '~/utils/tablist'
import { useId } from 'vue'
import { requestErrorMessage } from '~/utils/request-error'
import { senderNoticeText } from '~/utils/mail-reporter'
import type { SenderVerdict } from '~/types/api'
import { hasOpenPgpSignature, isOpenPgpKeyAttachment } from '../../shared/mail-openpgp'
import type { SenderNotice } from '../../shared/mail-reporter'
type Attachment = {
  filename: string
  contentType: string
  size: number
  cid: string | null
  disposition?: string
}
type Inspection = {
  headers: string
  html: string
  sanitizedHtml: string
  sanitizedFallback?: string | null
  text: string
  attachments: Attachment[]
  senderVerdict: SenderVerdict
  authenticationReport?: { authservId: string | null; results: SenderVerdict['results'] } | null
  senderNotice?: SenderNotice | null
}
type Verdict = { name: string; result: string; detail: string; tone: 'pass' | 'fail' | 'neutral' }

const props = defineProps<{ messageId: number | null; initialTab?: 'headers' | 'authentication' }>()
const open = defineModel<boolean>('open', { default: false })
const tab = ref<'headers' | 'authentication' | 'html' | 'sanitizedHtml' | 'text' | 'attachments'>('headers')
const tabId = useId()
const data = ref<Inspection | null>(null)
const pgpSignature = computed(() => hasOpenPgpSignature(data.value?.attachments || []))
const pgpKeys = computed(() => !!data.value?.attachments.some(isOpenPgpKeyAttachment))
const loading = ref(false)
const error = ref('')
const tabs = [
  { label: 'Headers', value: 'headers', icon: 'i-lucide-list' },
  { label: 'Authentication', value: 'authentication', icon: 'i-lucide-shield' },
  { label: 'Original HTML', value: 'html', icon: 'i-lucide-file-code-2' },
  { label: 'Safe HTML', value: 'sanitizedHtml', icon: 'i-lucide-shield-check' },
  { label: 'Text', value: 'text', icon: 'i-lucide-text' },
  { label: 'Attachments', value: 'attachments', icon: 'i-lucide-paperclip' },
] as const
let generation = 0
watch(
  [open, () => props.messageId],
  async () => {
    if (!open.value || !props.messageId) return
    const current = ++generation
    data.value = null
    loading.value = true
    error.value = ''
    try {
      const response = await $fetch<Inspection>(`/api/mail/${props.messageId}/inspect`)
      if (current === generation) data.value = response
    } catch (e: unknown) {
      if (current === generation) error.value = requestErrorMessage(e, 'Could not load message source.')
    } finally {
      if (current === generation) loading.value = false
    }
  },
  { immediate: true },
)
watch(
  open,
  isOpen => {
    if (isOpen) tab.value = props.initialTab ?? 'headers'
  },
  { immediate: true },
)

/** One entry per header; folded continuation lines stay with their header. */
const headers = computed(() =>
  (data.value?.headers || '')
    .split(/\r?\n(?=\S)/)
    .filter(Boolean)
    .map(raw => {
      const colon = raw.indexOf(':')
      return {
        name: colon > 0 ? raw.slice(0, colon) : raw,
        value:
          colon > 0
            ? raw
                .slice(colon + 1)
                .replace(/\r?\n\s+/g, '\n')
                .trim()
            : '',
      }
    }),
)
const verdicts = computed<Verdict[]>(() =>
  (['spf', 'dkim', 'dmarc'] as const).map(method => {
    const report = data.value?.authenticationReport ?? data.value?.senderVerdict
    const results = report?.results.filter(result => result.method === method) || []
    const shown =
      results.find(result => result.result === 'pass' && result.aligned) ||
      results.find(result => result.result === 'pass') ||
      results[0]
    const result = shown?.result || 'none'
    const tone =
      data.value?.senderVerdict.reporter &&
      data.value.senderNotice !== 'unknown-delivery' &&
      shown?.aligned &&
      result === 'pass'
        ? 'pass'
        : /fail|permerror|temperror/.test(result)
          ? 'fail'
          : 'neutral'
    const detail = shown?.domain || ''
    return { name: method.toUpperCase(), result, detail, tone }
  }),
)
const source = computed(() => {
  if (
    !data.value ||
    tab.value === 'headers' ||
    tab.value === 'authentication' ||
    tab.value === 'attachments'
  ) {
    return ''
  }
  return data.value[tab.value] || ''
})
function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
function attachmentIcon(type: string) {
  if (type.startsWith('image/')) return 'i-lucide-image'
  if (type.includes('pdf')) return 'i-lucide-file-text'
  if (type.includes('calendar')) return 'i-lucide-calendar'
  return 'i-lucide-file'
}
</script>

<template>
  <PostroomModal
    v-model:open="open"
    close
    title="Inspect message"
    description="Original source and the sanitized view. Source is shown as text."
    :ui="{ content: 'mail-inspect-panel', body: 'mail-inspect-body' }"
  >
    <template #body>
      <div class="mail-inspect-tools">
        <div class="mail-inspect-tabs" role="tablist" aria-label="Source view" @keydown="tablistKeys">
          <button
            v-for="item in tabs"
            :id="`${tabId}-${item.value}`"
            :key="item.value"
            type="button"
            role="tab"
            :class="{ active: tab === item.value }"
            :tabindex="tab === item.value ? 0 : -1"
            :aria-selected="tab === item.value"
            :aria-controls="`${tabId}-panel`"
            @click="tab = item.value"
          >
            <UIcon :name="item.icon" />{{ item.label
            }}<span
              v-if="item.value === 'attachments' && data?.attachments.length"
              class="mail-inspect-count"
              >{{ data.attachments.length }}</span
            >
          </button>
        </div>
        <UButton
          :href="`/api/mail/${messageId}/original`"
          external
          icon="i-lucide-download"
          variant="soft"
          color="neutral"
          size="sm"
          >Download .eml</UButton
        >
      </div>

      <div :id="`${tabId}-panel`" role="tabpanel" :aria-labelledby="`${tabId}-${tab}`">
        <div v-if="loading" class="mail-inspect-loading" role="status">
          <USkeleton v-for="n in 6" :key="n" class="h-6 w-full" />
        </div>
        <UAlert v-else-if="error" color="error" :description="error" />

        <template v-else-if="data && tab === 'authentication'">
          <MailOpenPgpStatus
            v-if="pgpSignature && messageId"
            :key="messageId"
            :message-id="messageId"
            signature
          />
          <p class="mail-inspect-reporter">
            {{
              data.senderVerdict.reporter
                ? `Receiving server ID ${data.senderVerdict.reporter}.`
                : data.authenticationReport?.authservId
                  ? `The message claims a report from ${data.authenticationReport.authservId}.`
                  : ''
            }}
            {{
              data.senderVerdict.verified
                ? 'The From domain was authenticated by your receiving server.'
                : senderNoticeText[data.senderNotice || 'missing-report']
            }}
          </p>
          <div class="mail-inspect-verdicts" aria-label="Sender authentication">
            <span v-for="verdict in verdicts" :key="verdict.name" :class="['mail-verdict', verdict.tone]">
              <UIcon
                :name="
                  verdict.tone === 'pass'
                    ? 'i-lucide-circle-check'
                    : verdict.tone === 'fail'
                      ? 'i-lucide-circle-x'
                      : 'i-lucide-circle-minus'
                "
              />
              <strong>{{ verdict.name }}</strong>{{ verdict.result
              }}<span v-if="verdict.detail" class="mail-verdict-domain">{{ verdict.detail }}</span>
            </span>
          </div>
        </template>
        <template v-else-if="data && tab === 'headers'">
          <dl class="mail-header-table" tabindex="0">
            <template v-for="(header, index) in headers" :key="index">
              <dt>{{ header.name }}</dt>
              <dd>{{ header.value }}</dd>
            </template>
          </dl>
        </template>

        <template v-else-if="data && tab === 'attachments'">
          <MailOpenPgpStatus
            v-if="pgpKeys && messageId"
            :key="messageId"
            :message-id="messageId"
            :signature="pgpSignature"
            show-key-attachments
          />
          <ul v-if="data.attachments.length" class="mail-inspect-attachments">
            <li v-for="(attachment, index) in data.attachments" :key="index">
              <span class="mail-inspect-file-icon"
                ><UIcon :name="attachmentIcon(attachment.contentType)"
              /></span>
              <span class="mail-inspect-file">
                <strong>{{ attachment.filename }}</strong>
                <span>
                  {{ attachment.contentType }} · {{ size(attachment.size) }}
                  <template v-if="attachment.disposition"> · {{ attachment.disposition }}</template>
                  <template v-if="attachment.cid"> · cid:{{ attachment.cid }}</template>
                </span>
              </span>
            </li>
          </ul>
          <p v-else class="mail-inspect-empty">This message has no MIME attachments.</p>
        </template>

        <p v-else-if="data && tab === 'sanitizedHtml' && data.sanitizedFallback" class="mail-inspect-empty">
          {{ data.sanitizedFallback }}
        </p>
        <pre v-else-if="data && source" class="mail-source-code" tabindex="0">{{ source }}</pre>
        <p v-else-if="data" class="mail-inspect-empty">Nothing in this part of the message.</p>
      </div>
    </template>
  </PostroomModal>
</template>

<style>
.mail-inspect-panel {
  width: min(1100px, calc(100vw - 24px));
  max-width: 1100px;
}

.mail-inspect-tools {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 16px;
}

.mail-inspect-tabs {
  display: flex;
  gap: 4px;
  max-width: 100%;
  overflow-x: auto;
  scrollbar-width: none;
}

.mail-inspect-tabs button {
  display: inline-flex;
  flex-shrink: 0;
  gap: 6px;
  align-items: center;
  padding: 4px 12px;
  font-size: var(--text-meta);
  font-weight: 500;
  color: var(--muted);
  cursor: pointer;
  border-radius: 999px;
  transition:
    background var(--duration-fast) var(--ease-out),
    color var(--duration-fast) var(--ease-out);
}

.mail-inspect-tabs button:hover {
  color: var(--ui-text-highlighted);
  background: var(--hover);
}

.mail-inspect-tabs button.active {
  color: var(--accent);
  background: var(--selected);
  box-shadow: inset 0 0 0 1px var(--selected-ring);
}

.mail-inspect-tabs .iconify {
  width: 13px;
  height: 13px;
}

.mail-inspect-count {
  padding: 0 6px;
  font-size: var(--text-tiny);
  font-weight: 600;
  background: var(--subtle);
  border-radius: 999px;
}

.mail-inspect-loading {
  display: grid;
  gap: 8px;
}

/* Authentication verdicts: the first thing people inspect a message for. */
.mail-inspect-reporter {
  margin-bottom: 8px;
  font-size: var(--text-meta);
  color: var(--muted);
}

.mail-verdict-domain {
  color: var(--muted);
}

.mail-inspect-verdicts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 14px;
}

.mail-verdict {
  --tone: var(--muted);

  display: inline-flex;
  gap: 6px;
  align-items: center;
  padding: 4px 12px 4px 8px;
  font-size: var(--text-meta);
  color: var(--ui-text);
  background: color-mix(in oklab, var(--tone) 13%, transparent);
  border: 1px solid color-mix(in oklab, var(--tone) 30%, transparent);
  border-radius: 999px;
}

.mail-verdict.pass {
  --tone: var(--c-green, #10b981);
}

.mail-verdict.fail {
  --tone: var(--c-red, #ef4444);
}

.mail-verdict .iconify {
  width: 15px;
  height: 15px;
  color: var(--tone);
}

.mail-verdict strong {
  font-weight: 700;
  color: var(--ui-text-highlighted);
  letter-spacing: 0.04em;
}

/* Headers read as a two-column table: name, then the value with its folded lines. */
.mail-header-table {
  display: grid;
  grid-template-columns: minmax(120px, max-content) minmax(0, 1fr);
  max-height: 60vh;
  overflow: auto;
  font-family: ui-monospace, 'SF Mono', menlo, monospace;
  font-size: var(--text-meta);
  line-height: 1.6;
  background: var(--subtle);
  border: 1px solid var(--line);
  border-radius: var(--radius-row);
}

.mail-header-table dt,
.mail-header-table dd {
  padding: 8px 14px;
  border-bottom: 1px solid var(--line);
}

/* Header names are quiet labels; the values are what you came to read. */
.mail-header-table dt {
  position: sticky;
  left: 0;
  font-weight: 600;
  color: var(--muted);
  white-space: nowrap;
  background: var(--subtle);
}

.mail-header-table dd {
  color: var(--ui-text-highlighted);
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.mail-header-table dt:nth-last-of-type(1),
.mail-header-table dd:last-of-type {
  border-bottom: 0;
}

.mail-source-code {
  max-height: 65vh;
  padding: 16px 18px;
  overflow: auto;
  font-family: ui-monospace, 'SF Mono', menlo, monospace;
  font-size: var(--text-meta);
  line-height: 1.65;
  color: var(--ui-text-highlighted);
  overflow-wrap: anywhere;
  tab-size: 2;
  white-space: pre-wrap;
  background: var(--subtle);
  border: 1px solid var(--line);
  border-radius: var(--radius-row);
}

.mail-inspect-attachments {
  display: grid;
  gap: 8px;
  padding: 0;
  margin: 0;
  list-style: none;
}

.mail-inspect-attachments li {
  display: flex;
  gap: 12px;
  align-items: center;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-row);
}

.mail-inspect-file-icon {
  display: grid;
  flex-shrink: 0;
  place-items: center;
  width: 34px;
  height: 34px;
  color: var(--c-cyan, #06b6d4);
  background: color-mix(in oklab, var(--c-cyan, #06b6d4) 14%, transparent);
  border-radius: 9px;
}

.mail-inspect-file {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.mail-inspect-file strong {
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: var(--text-small);
  font-weight: 600;
  white-space: nowrap;
}

.mail-inspect-file span {
  font-size: var(--text-meta);
  color: var(--muted);
  overflow-wrap: anywhere;
}

.mail-inspect-empty {
  padding: 40px 16px;
  font-size: var(--text-small);
  color: var(--muted);
  text-align: center;
}

@media (width <= 760px) {
  .mail-header-table {
    grid-template-columns: minmax(0, 1fr);
  }

  .mail-header-table dt {
    position: static;
    padding-bottom: 0;
    border-bottom: 0;
  }

  .mail-header-table dd {
    padding-top: 2px;
  }
}
</style>
