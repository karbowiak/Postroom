<script setup lang="ts">
import { useClipboardCopy } from '~/composables/useClipboardCopy'
import { useAccountQuery } from '~/composables/useAccountQuery'
import { useSettingsAction } from '~/composables/useSettingsAction'
import SettingsGroup from './SettingsGroup.vue'
import SettingsRow from './SettingsRow.vue'

const props = defineProps<{ url?: string; ready?: boolean }>()
const copyText = useClipboardCopy()
const accessQuery = useAccountQuery('mcp-access', request => request('/api/settings/mcp-access'))
const { data: access, error: loadError } = accessQuery
await accessQuery.refresh()
const { busy, error, act } = useSettingsAction(accessQuery.refetch)
const accessStatus = computed(() => {
  if (access.value?.enabled === false) return 'Access off'
  return props.ready && access.value?.enabled ? 'Ready' : 'Unavailable'
})
const saveAccess = (enabled: boolean) =>
  act(
    'mcp-access',
    () => $fetch('/api/settings/mcp-access', { method: 'PATCH', body: { enabled } }),
    'Could not change MCP access. Try again.',
  )

const toolGroups = [
  {
    label: 'Mail',
    icon: 'i-lucide-mail',
    tone: 'emerald',
    tools: [
      { name: 'mail_search', description: 'Search by keyword, meaning or both, with folder and tag filters' },
      { name: 'mail_get', description: 'Read a message as clean text with its tags' },
      { name: 'mail_folders', description: 'List folders with message and unread counts' },
      {
        name: 'mail_drafts / mail_inspect',
        description: 'Read drafts, original headers, HTML source and MIME metadata',
      },
      { name: 'mail_tags', description: 'Local tags, bundles and server keywords' },
      {
        name: 'mail_attachment_get / mail_labels_selection',
        description: 'Attachment bytes and folder-scoped label counts',
      },
    ],
  },
  {
    label: 'Mail changes',
    icon: 'i-lucide-pencil',
    tone: 'amber',
    tools: [
      { name: 'mail_mark_read / mail_set_flag', description: 'Set read state and flags' },
      { name: 'mail_move', description: 'Archive, trash, junk or move mail' },
      {
        name: 'mail_label_create / mail_label_change',
        description: 'Create and apply labels mirrored as IMAP keywords',
      },
      { name: 'mail_draft_create / mail_draft_save', description: 'Prepare and edit drafts without sending' },
      { name: 'mail_send / mail_send_cancel', description: 'Submit reviewed drafts or undo queued sends' },
      {
        name: 'mail_label_update / mail_label_delete / mail_label_retry',
        description: 'Maintain labels and retry server mirroring',
      },
      {
        name: 'mail_draft_attachment_add / mail_draft_sync / mail_draft_delete',
        description: 'Attach files, save to IMAP and discard drafts',
      },
    ],
  },
  {
    label: 'Calendar',
    icon: 'i-lucide-calendar-days',
    tone: 'sky',
    tools: [
      { name: 'calendar_list', description: 'List the calendars synced from your provider' },
      { name: 'calendar_events', description: 'Events in a date range, with recurrences expanded' },
      {
        name: 'calendar_search / calendar_get',
        description: 'Search across all dates and read full versioned objects',
      },
      {
        name: 'calendar_create / calendar_update / calendar_delete',
        description: 'Events, recurrence instances, attendees and reminders',
      },
      {
        name: 'calendar_object_put / calendar_free_busy',
        description: 'Full iCalendar, tasks, timezones and server availability',
      },
      {
        name: 'calendar_capabilities / calendar_dav_read / calendar_dav_write',
        description: 'Server capabilities, calendar management, sharing and extensions',
      },
    ],
  },
  {
    label: 'Contacts',
    icon: 'i-lucide-contact-round',
    tone: 'violet',
    tools: [
      { name: 'contacts_search', description: 'Find people by name, company, email or phone' },
      { name: 'contacts_get', description: 'Read every detail of one contact' },
      {
        name: 'contacts_create / contacts_update / contacts_delete',
        description: 'Versioned contact editing, photos and custom fields',
      },
      {
        name: 'contacts_duplicates / contacts_merge_preview / contacts_merge',
        description: 'Find duplicates and apply reviewed merges',
      },
      { name: 'contacts_groups / contacts_group_change', description: 'Contact group membership' },
      {
        name: 'contacts_address_books / contacts_field_schema / contacts_object_put',
        description: 'Address books, field discovery and full vCards',
      },
      {
        name: 'contacts_capabilities / contacts_dav_read / contacts_dav_write',
        description: 'Server capabilities, address-book management, sharing and extensions',
      },
    ],
  },
  {
    label: 'System',
    icon: 'i-lucide-activity',
    tone: 'amber',
    tools: [{ name: 'index_status', description: 'Sync, indexing and embedding progress' }],
  },
]
const steps = [
  'In ChatGPT on the web, open Plugins and select + → Add custom MCP server.',
  'Paste the endpoint above and choose OAuth with dynamic client registration.',
  'Sign in to Postroom when it asks.',
  'Choose read access, mail changes/sending, calendar writes and contact writes separately. Configure your client to ask before writes.',
]
const isLocal = computed(() => props.url?.startsWith('http:'))

function copy() {
  if (props.url) {
    return copyText(props.url, {
      success: 'MCP endpoint copied',
      icon: 'i-lucide-check',
      failure: 'Copy the endpoint from the field',
    })
  }
}
</script>

<template>
  <div class="dashboard">
    <section class="card dashboard-hero">
      <span class="hero-icon"><UIcon name="i-lucide-plug-zap" /></span>
      <div class="hero-copy">
        <div class="hero-title">
          <h1>Connect your assistant</h1>
          <span :class="['status-pill', { off: accessStatus !== 'Ready' }]"
            ><span class="status-dot" />{{ accessStatus }}</span
          >
        </div>
        <p>
          Search mail, calendars and contacts from ChatGPT or any MCP client, through one authenticated
          endpoint. Write tools request confirmation by default in ChatGPT; client settings control remembered
          approvals.
        </p>
        <div class="endpoint-field">
          <UIcon name="i-lucide-link" />
          <code>{{ url }}</code>
          <UButton icon="i-lucide-copy" size="sm" @click="copy">Copy</UButton>
        </div>
        <UAlert
          v-if="isLocal"
          color="warning"
          variant="soft"
          icon="i-lucide-triangle-alert"
          title="Local connection"
          description="Local MCP clients can connect now. ChatGPT needs an HTTPS address; set PUBLIC_URL before linking OAuth."
        />
      </div>
    </section>

    <div class="dashboard-grid">
      <SettingsGroup class="card dashboard-wide mcp-access" title="MCP access" title-hidden>
        <SettingsRow
          title="MCP access"
          description="Turn off access for all MCP clients. Existing tokens resume when you turn access back on."
        >
          <USwitch
            aria-label="MCP access"
            :model-value="access?.enabled"
            :disabled="!access || !!busy"
            @update:model-value="saveAccess"
          />
        </SettingsRow>
        <UAlert
          v-if="loadError || error"
          color="error"
          :description="error || 'MCP access could not be loaded.'"
        />
      </SettingsGroup>

      <section class="card" aria-labelledby="connect-steps">
        <h2 id="connect-steps" class="card-title"><UIcon name="i-lucide-list-checks" />Set up ChatGPT</h2>
        <ol class="step-list">
          <li v-for="(step, index) in steps" :key="step">
            <span class="step-number">{{ index + 1 }}</span>
            <span>{{ step }}</span>
          </li>
        </ol>
      </section>

      <section class="card" aria-labelledby="connect-details">
        <h2 id="connect-details" class="card-title"><UIcon name="i-lucide-shield-check" />Connection</h2>
        <dl class="setting-facts">
          <dt>Transport</dt>
          <dd>Streamable HTTP</dd>
          <dt>Authentication</dt>
          <dd>OAuth 2.0 with PKCE</dd>
          <dt>Access</dt>
          <dd>Separate read, mail.write, mail.send, calendar.write and contacts.write scopes</dd>
          <dt>Local clients</dt>
          <dd>Personal bearer token</dd>
        </dl>
      </section>

      <section class="card dashboard-wide" aria-labelledby="connect-tools">
        <h2 id="connect-tools" class="card-title"><UIcon name="i-lucide-wrench" />Available tools</h2>
        <div class="tool-groups">
          <div v-for="group in toolGroups" :key="group.label" :class="['tool-group', `tone-${group.tone}`]">
            <h3><UIcon :name="group.icon" />{{ group.label }}</h3>
            <div v-for="tool in group.tools" :key="tool.name" class="tool-item">
              <code>{{ tool.name }}</code>
              <span>{{ tool.description }}</span>
            </div>
          </div>
        </div>
      </section>

      <section class="card dashboard-wide">
        <h2 class="card-title"><UIcon name="i-lucide-key-round" />Local clients</h2>
        <PersonalToken />
      </section>
    </div>
  </div>
</template>

<style>
.mcp-access .setting-row {
  border-top: 0;
}

.dashboard-hero {
  display: flex;
  gap: 20px;
  align-items: flex-start;
  padding: 26px 28px;
  background: radial-gradient(80% 140% at 0% 0%, var(--aurora-a), transparent 60%), var(--card);
}

.hero-icon {
  display: grid;
  flex-shrink: 0;
  place-items: center;
  width: 52px;
  height: 52px;
  color: var(--on-accent);
  background: var(--grad);
  border-radius: 15px;
  box-shadow: 0 10px 24px -12px var(--glow);
}

.hero-icon .iconify {
  width: 26px;
  height: 26px;
}

.hero-copy {
  display: grid;
  flex: 1;
  gap: 12px;
  min-width: 0;
}

.hero-copy > * {
  min-width: 0;
}

.hero-title {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: center;
}

.hero-title h1 {
  font-size: 24px;
  font-weight: 650;
}

.hero-copy > p {
  max-width: 62ch;
  font-size: 14px;
  line-height: 1.6;
  color: var(--muted);
}

.endpoint-field {
  display: flex;
  gap: 10px;
  align-items: center;
  max-width: 680px;
  padding: 6px 6px 6px 14px;
  background: var(--subtle);
  border: 1px solid var(--line);
  border-radius: var(--radius-row);
}

.endpoint-field > .iconify {
  flex-shrink: 0;
  color: var(--accent);
}

.endpoint-field code {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 13px;
  white-space: nowrap;
}

.step-list {
  display: grid;
  gap: 14px;
  padding: 0;
  margin: 0;
  list-style: none;
}

.step-list li {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  font-size: 13px;
  line-height: 1.55;
}

.step-number {
  display: grid;
  flex-shrink: 0;
  place-items: center;
  width: 24px;
  height: 24px;
  font-size: 12px;
  font-weight: 700;
  color: var(--accent);
  background: var(--active);
  border-radius: 50%;
}

.tool-groups {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
  gap: 12px;
}

.tool-group {
  display: grid;
  gap: 4px;
  align-content: start;
  min-width: 0;
  padding: 14px;
  border: 1px solid var(--line);
  border-radius: var(--radius-row);
}

.tool-group h3 {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-bottom: 6px;
  font-size: 13px;
  font-weight: 650;
}

.tool-group h3 .iconify {
  color: var(--tone);
}

.tool-item {
  display: grid;
  gap: 2px;
  padding: 6px 0;
}

.tool-item code {
  font-size: 12px;
  font-weight: 600;
  color: var(--ui-text-highlighted);
  overflow-wrap: anywhere;
}

.tool-item span {
  font-size: 12px;
  line-height: 1.5;
  color: var(--muted);
}

@media (width <= 760px) {
  .dashboard-hero {
    flex-direction: column;
    padding: 20px;
  }

  .hero-copy {
    width: 100%;
  }
}
</style>
