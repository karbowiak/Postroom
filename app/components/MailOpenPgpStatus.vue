<script setup lang="ts">
import { useQueryCache } from '@pinia/colada'
import type { MailKeyAttachment, MailSignature } from '../../shared/mail-openpgp'
import type { MailOpenPgpEvidence } from '~/types/api'
import { useAccountId, useAccountQuery } from '~/composables/useAccountQuery'
import { useSettingsAction } from '~/composables/useSettingsAction'

const props = defineProps<{ messageId: number; signature: boolean; showKeyAttachments?: boolean }>()
const cache = useQueryCache()
const userId = useAccountId()
const query = useAccountQuery(
  () => ['mail-openpgp', props.messageId],
  request => request<MailOpenPgpEvidence>(`/api/mail/${props.messageId}/openpgp`),
  { enabled: false },
)
const { data, error, asyncStatus, refetch } = query
const pending = computed(() => asyncStatus.value === 'loading')
const selected = ref<MailKeyAttachment | null>(null)
const email = ref('')
const { act, busy, error: importError, notice } = useSettingsAction(refetch)

const problemText = {
  unavailable: 'Original unavailable for OpenPGP verification.',
  limit: 'The original exceeds the limits for OpenPGP verification.',
  malformed: 'OpenPGP verification could not read the MIME structure or signature.',
  'key-store': 'Imported OpenPGP keys are unavailable. Try again later.',
}

function description(signer: MailSignature) {
  switch (signer.status) {
    case 'matching':
      return `Signed with a key you linked to ${data.value?.from}.`
    case 'different':
      return data.value?.from
        ? 'Signed with an imported key. From differs from the addresses you linked to it.'
        : 'Signed with an imported key. The message has no single From address to match.'
    case 'unknown':
      return 'OpenPGP signature present. The signing key is unknown.'
    case 'bad':
      return 'Signature failed. The signed content or signature may have changed.'
    case 'unusable':
      return 'The signature matches an imported key that is no longer usable for signing.'
    case 'unchecked':
      return 'Postroom could not check this OpenPGP signature.'
  }
}

function review(attachment: MailKeyAttachment) {
  selected.value = attachment
  email.value = ''
  importError.value = ''
  notice.value = ''
}

async function save() {
  const attachment = selected.value
  if (!attachment) return
  await act(
    'import',
    async () => {
      await $fetch(`/api/mail/${props.messageId}/openpgp-key`, {
        method: 'POST',
        body: { part: attachment.part, fingerprint: attachment.fingerprint, email: email.value.trim() },
      })
      const filter = { key: [userId, 'mail-openpgp'] }
      cache.cancelQueries(filter)
      cache.setQueriesData(filter, () => undefined)
      await cache.invalidateQueries({ key: [userId, 'mail-public-keys'] }, false)
      selected.value = null
      return 'Public key imported.'
    },
    'Could not import the public key.',
  )
}
</script>

<template>
  <section class="mail-openpgp" aria-label="OpenPGP">
    <div v-if="!data" class="mail-openpgp-action">
      <UButton
        variant="soft"
        color="neutral"
        size="sm"
        :icon="signature ? 'i-lucide-signature' : 'i-lucide-key-round'"
        :loading="pending"
        @click="refetch()"
      >
        {{ signature ? 'Check OpenPGP signature' : 'Check for attached public keys' }}
      </UButton>
      <span v-if="error" role="alert">Could not check the original. Try again.</span>
    </div>
    <template v-else>
      <div v-if="data.problem" role="status">{{ problemText[data.problem] }}</div>
      <template v-for="part in data.parts" :key="part.part">
        <div class="mail-openpgp-section">
          <strong>OpenPGP signature on MIME part {{ part.part }}</strong>
          <p v-if="part.covers.length === 1">
            Covers <bdi>{{ part.covers[0]?.name || part.covers[0]?.type }}</bdi> in the original message.
          </p>
          <details v-else>
            <summary>Covers {{ part.covers.length }} MIME parts in the original</summary>
            <ul class="mail-openpgp-parts">
              <li v-for="covered in part.covers" :key="covered.part">
                {{ covered.part }} · <bdi>{{ covered.name || covered.type }}</bdi>
              </li>
            </ul>
          </details>
          <ul class="mail-openpgp-signers">
            <li
              v-for="signer in part.signatures"
              :key="`${signer.keyId}-${signer.status}-${signer.fingerprint}`"
            >
              <p>{{ description(signer) }}</p>
              <p v-if="signer.fingerprint || signer.keyId" class="mail-openpgp-detail">
                {{ signer.fingerprint ? 'Fingerprint' : 'Claimed key ID' }}
                <bdi class="font-mono">{{ signer.fingerprint || signer.keyId }}</bdi>
              </p>
              <p v-if="signer.status === 'different' && signer.emails.length" class="mail-openpgp-detail">
                Linked addresses {{ signer.emails.join(', ') }}
              </p>
              <UButton
                v-for="attachment in signer.importable"
                :key="attachment.part"
                size="sm"
                color="neutral"
                variant="soft"
                @click="review(attachment)"
              >
                Review attached key
              </UButton>
            </li>
          </ul>
        </div>
      </template>
      <p v-if="data.parts.length" class="mail-openpgp-detail">
        The outer From and Subject are outside the signature.
      </p>
      <p v-if="!data.parts.length && !data.keyAttachments.length && !data.problem" role="status">
        {{
          signature ? 'No supported PGP/MIME signature found.' : 'No supported public key attachment found.'
        }}
      </p>
      <ul v-if="showKeyAttachments && data.keyAttachments.length" class="mail-openpgp-signers">
        <li v-for="attachment in data.keyAttachments" :key="attachment.part">
          <UButton color="neutral" size="sm" variant="soft" @click="review(attachment)">
            Review public key · <bdi>{{ attachment.name || `MIME part ${attachment.part}` }}</bdi>
          </UButton>
        </li>
      </ul>
      <UButton
        v-if="signature"
        size="sm"
        variant="link"
        color="neutral"
        :loading="pending"
        @click="refetch()"
      >
        Check again
      </UButton>
      <p v-if="error" role="alert">Could not refresh the original. Try again.</p>
    </template>

    <form v-if="selected" class="mail-openpgp-section" @submit.prevent="save">
      <strong>Import public key</strong>
      <p>Compare the fingerprint with the signer through a channel you already trust.</p>
      <p class="font-mono">{{ selected.fingerprint }}</p>
      <UFormField label="Email address to link">
        <UInput v-model="email" type="email" required maxlength="254" />
      </UFormField>
      <div class="mail-openpgp-action">
        <UButton type="submit" :loading="!!busy">Import key</UButton>
        <UButton type="button" variant="ghost" color="neutral" :disabled="!!busy" @click="selected = null">
          Cancel
        </UButton>
      </div>
    </form>
    <p v-if="importError" role="alert">{{ importError }}</p>
    <p v-else-if="notice" role="status">{{ notice }}</p>
  </section>
</template>

<style scoped>
@layer postroom {
  .mail-openpgp {
    display: grid;
    gap: 8px;
    padding-block: 8px;
    font-size: var(--text-small);
    overflow-wrap: anywhere;
  }

  .mail-openpgp-section {
    display: grid;
    gap: 4px;
    padding-block-start: 8px;
    border-block-start: 1px solid var(--line);
  }

  .mail-openpgp-signers {
    display: grid;
    gap: 8px;
  }

  .mail-openpgp-parts {
    padding-inline-start: 16px;
    list-style: disc;
  }

  .mail-openpgp-detail {
    color: var(--ui-text-muted);
  }

  .mail-openpgp-action {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
  }
}
</style>
