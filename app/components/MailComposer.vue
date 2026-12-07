<script setup lang="ts">
import { nextTick } from 'vue'
import type { MailDraft } from '~/types/api'
import { requestErrorMessage } from '~/utils/request-error'
import { mailSendingTitle } from '~/utils/mail-presentation'
import type { MailtoDraft } from '../../shared/mail-links'
type SendingAccount = { id: number; label: string; email: string }
const props = defineProps<{
  draftId: string | null
  sender?: string
  signature?: string
  /** Mail accounts to send from; the first is the default. */
  accounts?: SendingAccount[]
}>()
const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{ changed: [] }>()
const toast = useToast()
const form = reactive({ to: '', cc: '', bcc: '', subject: '', text: '', attachmentIds: [] as string[] })
const files = ref<{ id: string; filename: string; size: number }[]>([])
// A new composer opens immediately, before the server has allocated the rest of the draft.
type ComposerDraft = Partial<MailDraft> & Pick<MailDraft, 'state' | 'references'>
const row = ref<ComposerDraft | null>(null)
const loading = ref(false)
const saving = ref(false)
const sending = ref(false)
const uploading = ref(false)
const error = ref('')
const discarding = ref(false)
const showCc = ref(false)
const showBcc = ref(false)
const confirmDiscard = ref(false)
const saved = ref(false)
const creating = ref(false)
const activeId = ref<string | null>(props.draftId)
const fileInput = useTemplateRef<HTMLInputElement>('fileInput')
const editable = computed(() => row.value?.state === 'draft')
// Replies go out from the account the message arrived in; new mail from the default (the first).
const fromAccount = computed<number | undefined>(() => row.value?.mailAccountId ?? props.accounts?.[0]?.id)
const fromItems = computed(() =>
  (props.accounts || []).map(account => ({
    label:
      account.label && account.label !== account.email
        ? `${account.label} <${account.email}>`
        : account.email,
    value: account.id,
  })),
)
const senderAddress = computed(
  () => props.accounts?.find(account => account.id === fromAccount.value)?.email || props.sender,
)
const switchingFrom = ref(false)
/** Sends this draft from another account: pending edits are saved first, so the switch cannot race them. */
async function chooseFrom(mailAccountId: number) {
  if (mailAccountId === fromAccount.value || (row.value && !editable.value)) return
  switchingFrom.value = true
  error.value = ''
  try {
    await ensureCreated()
    await save()
    const result = await $fetch<{ revision: number; mailAccountId: number | null }>(
      `/api/mail/drafts/${activeId.value}/account`,
      {
        method: 'PUT',
        body: { mailAccountId, revision },
      },
    )
    revision = result.revision
    if (row.value) row.value = { ...row.value, revision, mailAccountId: result.mailAccountId }
    emit('changed')
  } catch (e) {
    error.value = requestErrorMessage(e, 'Could not change the sending account.')
  } finally {
    switchingFrom.value = false
  }
}
function focusComposer(event?: Event) {
  event?.preventDefault()
  const focus = () => {
    const target = recipients(form.to).length ? 'compose-body' : 'compose-to'
    const control = document.getElementById(target) || document.getElementById('compose-heading')
    control?.focus()
  }
  // Move focus before the background is hidden, even while the draft is loading.
  focus()
  void nextTick(focus)
}
let revision = 0
let version = 0
let confirmed = 0
let applying = false
let savePromise: Promise<void> | null = null
let timer: ReturnType<typeof setTimeout> | undefined
let generation = 0
let creationPromise: Promise<void> | null = null
let createMode: 'new' | 'reply' | 'reply-all' | 'forward' = 'new'
let sourceId: number | undefined
let creationKey = ''
const recipients = (value: string) =>
  value
    .split(/[,;\n]/)
    .map(v => (v.match(/<([^<>]+)>/)?.[1] || v).trim())
    .filter(Boolean)
const payload = () => ({
  id: activeId.value!,
  revision,
  to: recipients(form.to),
  cc: recipients(form.cc),
  bcc: recipients(form.bcc),
  subject: form.subject,
  text: form.text,
  attachmentIds: [...form.attachmentIds],
  references: row.value?.references || [],
  ...(row.value?.inReplyTo ? { inReplyTo: row.value.inReplyTo } : {}),
})
watch(
  form,
  () => {
    if (applying || !editable.value) return
    version++
    saved.value = false
    clearTimeout(timer)
    timer = setTimeout(() => void save().catch(() => {}), 650)
  },
  { deep: true, flush: 'sync' },
)
watch(
  [() => props.draftId, open],
  async () => {
    if (!open.value || !props.draftId) return
    const current = ++generation
    loading.value = true
    row.value = null
    activeId.value = null
    error.value = ''
    clearTimeout(timer)
    try {
      const result = await $fetch(`/api/mail/drafts/${props.draftId}`)
      if (current !== generation) return
      applying = true
      row.value = result
      activeId.value = result.id
      revision = result.revision
      version = confirmed = 0
      Object.assign(form, {
        to: result.to.join(', '),
        cc: result.cc.join(', '),
        bcc: result.bcc.join(', '),
        subject: result.subject,
        text: result.text,
        attachmentIds: [...result.attachmentIds],
      })
      files.value = result.attachments
      showCc.value = !!result.cc.length
      showBcc.value = !!result.bcc.length
      confirmDiscard.value = false
      saved.value = true
      applying = false
      focusComposer()
    } catch (e) {
      if (current === generation) error.value = requestErrorMessage(e, 'Could not open the draft.')
    } finally {
      if (current === generation) loading.value = false
    }
  },
  { immediate: true },
)
async function save() {
  clearTimeout(timer)
  if (savePromise) return savePromise
  if (!editable.value) return
  await ensureCreated()
  if (savePromise) return savePromise
  if (!activeId.value || confirmed >= version) {
    saved.value = true
    return
  }
  const id = activeId.value
  savePromise = (async () => {
    saving.value = true
    error.value = ''
    try {
      while (confirmed < version) {
        const writing = version
        const result = await $fetch(`/api/mail/drafts/${id}`, { method: 'PUT', body: payload() })
        revision = result.revision
        confirmed = writing
        if (row.value) row.value = { ...row.value, revision, error: result.error }
      }
      saved.value = true
      emit('changed')
    } catch (e) {
      error.value = requestErrorMessage(e, 'Draft could not be saved. Your edits are still here.')
      throw e
    } finally {
      saving.value = false
      savePromise = null
    }
  })()
  return savePromise
}
async function close() {
  if (uploading.value || sending.value || loading.value) return
  try {
    await save()
    open.value = false
  } catch {
    /* Keep unsaved edits visible. */
  }
}
async function send() {
  sending.value = true
  error.value = ''
  const sentTo = [form.to, form.cc, form.bcc].filter(Boolean).join(', ')
  try {
    await save()
    const result = await $fetch(`/api/mail/drafts/${activeId.value}/send`, {
      method: 'POST',
      body: { revision },
    })
    row.value = result
    emit('changed')
    open.value = false
    // The end of writing a mail: name who it goes to, and keep the way back in reach.
    toast.add({
      icon: 'i-lucide-send-horizontal',
      title: mailSendingTitle(sentTo),
      description: 'It waits in the Outbox until your undo window ends.',
      duration: 12000,
      actions: [
        {
          label: 'Undo send',
          onClick: async () => {
            try {
              await $fetch(`/api/mail/drafts/${result.id}/cancel`, { method: 'POST' })
              emit('changed')
              toast.add({ title: 'Send cancelled. Your draft is saved.' })
            } catch (e) {
              toast.add({ title: requestErrorMessage(e, 'Submission has already started.'), color: 'error' })
            }
          },
        },
      ],
    })
  } catch (e) {
    error.value = requestErrorMessage(e, 'Could not queue this message.')
  } finally {
    sending.value = false
  }
}
async function cancel() {
  try {
    row.value = await $fetch(`/api/mail/drafts/${activeId.value}/cancel`, { method: 'POST' })
    emit('changed')
  } catch (e) {
    error.value = requestErrorMessage(e, 'Could not cancel this send.')
  }
}
async function discard() {
  discarding.value = true
  try {
    await save()
    await $fetch(`/api/mail/drafts/${activeId.value}`, { method: 'DELETE' })
    open.value = false
    emit('changed')
  } catch (e) {
    error.value = requestErrorMessage(e, 'Could not discard this draft.')
  } finally {
    discarding.value = false
  }
}
async function attach(event: Event) {
  const input = event.target as HTMLInputElement
  const chosen = [...(input.files || [])]
  input.value = ''
  uploading.value = true
  error.value = ''
  try {
    await save()
    for (const file of chosen) {
      if (file.size > 10 * 1024 * 1024) throw new Error(`${file.name} exceeds the 10 MB attachment limit.`)
      const bytes = new Uint8Array(await file.arrayBuffer())
      let binary = ''
      for (let i = 0; i < bytes.length; i += 8192) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
      }
      const result = await $fetch(`/api/mail/drafts/${activeId.value}/attachments`, {
        method: 'POST',
        body: {
          filename: file.name,
          contentType: file.type || 'application/octet-stream',
          base64: btoa(binary),
        },
      })
      files.value.push(result)
      form.attachmentIds.push(result.id)
      await save()
    }
  } catch (e) {
    error.value = requestErrorMessage(e, 'Could not attach this file.', true)
  } finally {
    uploading.value = false
  }
}
async function removeFile(id: string) {
  form.attachmentIds = form.attachmentIds.filter(value => value !== id)
  try {
    await save()
    files.value = files.value.filter(file => file.id !== id)
  } catch {
    /* Preserve the save error. */
  }
}
function beforeUnload(event: BeforeUnloadEvent) {
  if (version > confirmed) {
    event.preventDefault()
    event.returnValue = ''
  }
}
async function ensureCreated() {
  if (activeId.value) return
  if (creationPromise) return creationPromise
  const current = generation
  creating.value = true
  creationPromise = (async () => {
    try {
      const result = await $fetch('/api/mail/drafts', {
        method: 'POST',
        body: {
          mode: createMode,
          ...(sourceId ? { messageId: sourceId } : {}),
          ...(createMode === 'new' ? { id: creationKey } : {}),
        },
      })
      if (current !== generation) return
      activeId.value = result.id
      revision = result.revision
      row.value = result
      if (version === 0) {
        applying = true
        Object.assign(form, {
          to: result.to.join(', '),
          cc: result.cc.join(', '),
          bcc: result.bcc.join(', '),
          subject: result.subject,
          text: result.text,
          attachmentIds: [...result.attachmentIds],
        })
        files.value = result.attachments
        showCc.value = !!result.cc.length
        showBcc.value = !!result.bcc.length
        applying = false
        saved.value = true
      }
      if (createMode !== 'new') focusComposer()
      emit('changed')
    } finally {
      creating.value = false
      loading.value = false
      creationPromise = null
    }
  })()
  return creationPromise
}
async function create(
  mode: 'new' | 'reply' | 'reply-all' | 'forward' = 'new',
  messageId?: number,
  link?: MailtoDraft,
) {
  generation++
  clearTimeout(timer)
  activeId.value = null
  createMode = mode
  sourceId = messageId
  creationKey = crypto.randomUUID()
  version = confirmed = revision = 0
  error.value = ''
  saved.value = false
  confirmDiscard.value = false
  showCc.value = showBcc.value = false
  files.value = []
  applying = true
  row.value = { state: 'draft', references: [] }
  Object.assign(form, {
    to: '',
    cc: '',
    bcc: '',
    subject: '',
    text: props.signature ? `\n\n-- \n${props.signature}` : '',
    attachmentIds: [],
  })
  if (mode === 'new' && link) {
    version++
    Object.assign(form, { ...link, text: link.text + form.text })
    showCc.value = !!link.cc
    showBcc.value = !!link.bcc
  }
  applying = false
  loading.value = mode !== 'new'
  open.value = true
  try {
    await ensureCreated()
  } catch (e) {
    error.value = requestErrorMessage(
      e,
      'Could not create a draft. Your text is still here; closing or sending will retry.',
    )
    throw e
  }
  if (link) await save()
}
defineExpose({ create })
onMounted(() => window.addEventListener('beforeunload', beforeUnload))
onBeforeUnmount(() => {
  clearTimeout(timer)
  window.removeEventListener('beforeunload', beforeUnload)
})
</script>
<template>
  <PostroomModal
    :open="open"
    :close-on-outside="false"
    :content="{ onOpenAutoFocus: focusComposer }"
    title="New message"
    description="Compose an email. Drafts save automatically."
    :ui="{
      content: 'mail-compose-panel',
      header: 'mail-compose-header',
      body: 'mail-compose-main',
      footer: 'mail-compose-footer-shell',
      description: 'sr-only',
      wrapper: 'composer-heading-wrap',
    }"
    @update:open="
      value => {
        if (!value) void close()
      }
    "
  >
    <template #title
      ><span id="compose-heading" class="composer-heading" tabindex="-1"
        ><span>New message</span></span
      ></template
    >
    <template #close
      ><UButton
        icon="i-lucide-x"
        variant="ghost"
        color="neutral"
        aria-label="Close composer"
        :disabled="saving || uploading || sending || loading"
    /></template>
    <template #body>
      <div v-if="loading" class="muted" role="status">Opening draft…</div>
      <div v-else-if="row" class="mail-compose-form">
        <div class="composer-notices">
          <UAlert
            v-if="row.state === 'uncertain'"
            color="warning"
            title="Delivery status is uncertain"
            description="The connection ended during submission. Check Sent and confirm delivery before composing a replacement. This message will not be retried automatically."
          />
          <UAlert
            v-else-if="row.state !== 'draft'"
            color="info"
            :title="
              row.state === 'queued'
                ? 'Waiting in Outbox'
                : row.state === 'sent-unfiled'
                  ? 'Sent · saving a Sent copy'
                  : 'Message submitted'
            "
            :description="row.error || 'This message can no longer be edited.'"
          />
          <UAlert v-if="row.warning" color="warning" :description="row.warning" />
        </div>
        <div class="composer-envelope">
          <div class="composer-field">
            <label for="compose-to">To</label
            ><MailRecipients
              id="compose-to"
              v-model="form.to"
              :disabled="!editable"
              placeholder="Add recipients"
            />
            <div class="composer-copy-actions">
              <UButton v-if="!showCc" variant="ghost" color="neutral" size="xs" @click="showCc = true"
                >Cc</UButton
              ><UButton v-if="!showBcc" variant="ghost" color="neutral" size="xs" @click="showBcc = true"
                >Bcc</UButton
              >
            </div>
          </div>
          <div v-if="showCc" class="composer-field">
            <label for="compose-cc">Cc</label
            ><MailRecipients
              id="compose-cc"
              v-model="form.cc"
              :disabled="!editable"
              placeholder="Copy recipients"
            />
          </div>
          <div v-if="showBcc" class="composer-field">
            <label for="compose-bcc">Bcc</label
            ><MailRecipients
              id="compose-bcc"
              v-model="form.bcc"
              :disabled="!editable"
              placeholder="Hidden recipients"
            />
          </div>
          <div class="composer-field">
            <label for="compose-subject">Subject</label
            ><input
              id="compose-subject"
              v-model="form.subject"
              :disabled="!editable"
              maxlength="998"
              placeholder="Add a subject"
              class="composer-subject"
            />
          </div>
          <div class="composer-field composer-from">
            <span class="composer-field-label">From</span
            ><USelect
              v-if="fromItems.length > 1"
              :model-value="fromAccount"
              :items="fromItems"
              :disabled="(!!row && !editable) || switchingFrom"
              :loading="switchingFrom"
              aria-label="Send from"
              variant="ghost"
              size="sm"
              class="composer-from-select"
              @update:model-value="value => void chooseFrom(Number(value))"
            /><span v-else class="composer-sender">{{ senderAddress || 'Your account' }}</span
            ><span
              class="composer-signature"
              :title="
                signature
                  ? 'Your signature is set in Settings → Mail.'
                  : 'Add a signature in Settings → Mail.'
              "
              >Signature: {{ signature && form.text.includes(signature) ? 'Account' : 'None' }}</span
            ><span class="composer-format">Plain text</span>
          </div>
        </div>
        <label class="sr-only" for="compose-body">Message</label>
        <textarea
          id="compose-body"
          v-model="form.text"
          :disabled="!editable"
          maxlength="1000000"
          class="composer-body"
          placeholder="Write your message…"
        />
        <div v-if="files.length" class="composer-attachments">
          <div
            v-for="file in files.filter(file => form.attachmentIds.includes(file.id))"
            :key="file.id"
            class="composer-file"
          >
            <UIcon name="i-lucide-paperclip" /><span
              >{{ file.filename }} <small class="muted">{{ Math.ceil(file.size / 1024) }} KB</small></span
            ><UButton
              v-if="editable"
              icon="i-lucide-x"
              variant="ghost"
              color="neutral"
              size="xs"
              :aria-label="`Remove ${file.filename}`"
              :disabled="uploading || saving"
              @click="removeFile(file.id)"
            />
          </div>
        </div>
        <input
          ref="fileInput"
          type="file"
          multiple
          class="sr-only"
          aria-label="Attach files"
          @change="attach"
        />
        <div class="composer-notices">
          <UAlert v-if="error" color="error" :description="error" />
          <p v-else-if="row.error" class="error-text" role="status">{{ row.error }}</p>
          <p v-if="confirmDiscard" class="muted">
            Discard this draft and its attachments?
            <UButton color="error" variant="soft" :loading="discarding" @click="discard"
              >Discard draft</UButton
            ><UButton variant="ghost" color="neutral" @click="confirmDiscard = false">Keep editing</UButton>
          </p>
        </div>
      </div>
      <UAlert v-else-if="error" color="error" :description="error" />
    </template>
    <template #footer>
      <div class="composer-footer">
        <UButton
          v-if="editable"
          icon="i-lucide-trash-2"
          variant="ghost"
          color="neutral"
          title="Discard draft"
          aria-label="Discard draft"
          :disabled="sending || uploading"
          @click="confirmDiscard = true"
        />
        <span class="composer-save-status" role="status"
          ><UIcon
            :name="
              creating || saving ? 'i-lucide-loader-circle' : saved ? 'i-lucide-check' : 'i-lucide-pencil'
            "
            :class="{ 'animate-spin': creating || saving }"
          />{{
            creating ? 'Creating draft…' : saving ? 'Saving…' : saved ? 'Draft saved' : 'Unsaved edits'
          }}</span
        >
        <span class="composer-footer-spacer" />
        <template v-if="editable"
          ><UButton
            icon="i-lucide-paperclip"
            variant="ghost"
            color="neutral"
            class="composer-attach"
            title="Attach files"
            aria-label="Attach files"
            :loading="uploading"
            :disabled="sending"
            @click="fileInput?.click()"
          /><UButton
            icon="i-lucide-send"
            class="composer-send"
            :loading="sending"
            :disabled="loading || uploading || (!form.to.trim() && !form.cc.trim() && !form.bcc.trim())"
            @click="send"
            >Send</UButton
          ></template
        ><UButton v-else-if="row?.state === 'queued'" variant="soft" :disabled="sending" @click="cancel"
          >Undo send</UButton
        >
      </div>
    </template>
  </PostroomModal>
</template>
<style>
.mail-compose-panel {
  width: min(1100px, calc(100vw - 32px));
  max-width: 1100px;
  height: min(820px, calc(100dvh - 48px));
  max-height: calc(100dvh - 48px);
}

.mail-compose-header {
  gap: 14px;
}

.composer-heading-wrap {
  flex: 1;
  min-width: 0;
}

.composer-heading {
  display: flex;
  gap: 12px;
  align-items: center;
  font-size: var(--text-heading);
  font-weight: 600;
}

.composer-heading > .iconify {
  box-sizing: content-box;
  width: 19px;
  height: 19px;
  padding: 8px;
  color: var(--on-accent);
  background: var(--grad);
  border-radius: 9px;
  box-shadow: 0 6px 16px -8px var(--glow);
}

.composer-heading-status {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  margin-left: 20px;
  font-size: var(--text-meta);
  font-weight: 400;
  color: var(--muted);
}

.composer-header-actions {
  display: flex;
  gap: 10px;
  align-items: center;
}

.mail-compose-main {
  display: flex;
  flex: 1;
  min-height: 0;
  padding: 0;
  overflow: auto;
}

.mail-compose-main > .muted {
  padding: 24px;
}

.mail-compose-form {
  display: flex;
  flex: 1;
  flex-direction: column;

  /* Without this a long unbroken sender address sets the form's width and pushes Cc/Bcc off a phone screen. */
  min-width: 0;
  min-height: 100%;
}

.composer-notices:empty {
  display: none;
}

.composer-notices:not(:empty) {
  display: grid;
  gap: 10px;
  padding: 16px 24px;
}

/* From on top, light labels, actions in the footer. */
.composer-envelope {
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding-inline: 24px;
}

.composer-field {
  display: flex;
  gap: 16px;
  align-items: center;
  min-height: 44px;
  padding: 4px 0;
  border-bottom: 1px solid var(--line);
}

.composer-field > label,
.composer-field-label {
  flex: 0 0 56px;
  font-size: var(--text-small);
  font-weight: 500;
  color: var(--muted);
}

.composer-copy-actions {
  display: flex;
  gap: 4px;
  align-items: center;
}

.composer-subject {
  flex: 1;
  min-width: 0;
  padding: 4px 0;
  font-size: var(--text-body);
  color: var(--ui-text-highlighted);
  background: transparent;
  border: 0;
  border-radius: 4px;
}

.composer-subject:focus-visible {
  outline: 1px solid color-mix(in oklab, var(--accent) 45%, transparent);
  outline-offset: 4px;
}

.composer-from-select {
  min-width: 0;
  max-width: 100%;
}

.composer-sender {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: var(--text-small);
  color: var(--ui-text);
  white-space: nowrap;
}

.composer-signature,
.composer-format {
  font-size: var(--text-meta);
  color: var(--muted);
  white-space: nowrap;
}

.composer-format {
  padding-left: 14px;
  border-left: 1px solid var(--line);
}

.composer-body {
  flex: 1;
  width: 100%;
  min-height: 280px;
  padding: 28px;
  font-family: var(--reading-font);
  font-size: max(var(--text-lead), var(--reading-size));
  line-height: 1.75;
  color: var(--ui-text-highlighted);
  resize: none;
  background: transparent;
  border: 0;
  border-radius: 0;
}

.composer-body:focus-visible {
  outline: 1px solid color-mix(in oklab, var(--accent) 35%, transparent);
  outline-offset: -5px;
}

.mail-compose-footer-shell {
  padding: 12px 20px;
}

.composer-footer {
  display: flex;
  flex: 1;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.composer-save-status {
  display: flex;
  flex: 1;
  gap: 6px;
  align-items: center;
  justify-content: flex-end;
  min-width: 80px;
  font-size: var(--text-meta);
  color: var(--muted);
}

.composer-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 0 24px 20px;
}

@media (width <=760px) {
  .mail-compose-panel {
    width: calc(100vw - 16px);
    height: calc(100dvh - 24px);
    max-height: calc(100dvh - 24px);
  }

  .mail-compose-header {
    gap: 6px;
    min-height: 64px;
    padding: 12px;
  }

  .composer-heading {
    gap: 8px;
    font-size: var(--text-body);
  }

  .composer-heading-status,
  .composer-signature {
    display: none;
  }

  .composer-header-actions {
    gap: 4px;
  }

  .composer-envelope {
    padding-inline: 16px;
  }

  .composer-field {
    gap: 10px;
  }

  .composer-field > label,
  .composer-field-label {
    flex-basis: 46px;
  }

  .composer-body {
    padding: 22px 16px;
  }

  .composer-save-status {
    font-size: var(--text-label);
  }

  .mail-compose-footer-shell {
    padding: 10px;
  }
}

.composer-file {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 6px 8px;
  overflow-wrap: anywhere;
  background: var(--subtle);
  border-radius: var(--radius-control);
}

/* Colour: an accent wash on the header, a gradient tile for the icon, and a state-coloured status. */

.composer-heading-status[data-state='saved'] .iconify {
  color: var(--c-green, #10b981);
}

.composer-heading-status[data-state='dirty'] .iconify {
  color: var(--c-yellow, #eab308);
}

.composer-recipient-dot {
  flex-shrink: 0;
  width: 8px;
  height: 8px;
  background: oklch(var(--avatar-l) var(--avatar-c) var(--avatar-h, 160));
  border-radius: 50%;
}

.composer-file .iconify {
  color: var(--c-cyan, #06b6d4);
}

.composer-envelope .composer-from {
  order: -1;
}

.composer-field :is(input, .mail-recipients) {
  background: transparent;
  border-color: transparent;
  box-shadow: none;
}

.composer-footer-spacer {
  flex: 1;
}

.composer-footer .composer-save-status {
  flex: 0 1 auto;
  justify-content: flex-start;
}

/* A focused field lights its row's line instead of drawing a box. */
.composer-field:focus-within {
  border-bottom-color: color-mix(in oklab, var(--accent) 70%, transparent);
}

.composer-field .composer-recipients:focus-within {
  outline: none;
}

.composer-send {
  padding-inline: 16px;
}

.composer-footer .composer-attach {
  color: var(--ui-text-muted);
}
</style>
