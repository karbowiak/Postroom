<script setup lang="ts">
const props = defineProps<{ url?: string; ready?: boolean }>()
const toast = useToast()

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
    ],
  },
  {
    label: 'Calendar',
    icon: 'i-lucide-calendar-days',
    tone: 'sky',
    tools: [
      { name: 'calendar_list', description: 'List the calendars synced from Nextcloud' },
      { name: 'calendar_events', description: 'Events in a date range, with recurrences expanded' },
    ],
  },
  {
    label: 'Contacts',
    icon: 'i-lucide-contact-round',
    tone: 'violet',
    tools: [
      { name: 'contacts_search', description: 'Find people by name, company, email or phone' },
      { name: 'contacts_get', description: 'Read every detail of one contact' },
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
  'In ChatGPT, open Settings → Connectors and add a custom MCP server.',
  'Paste the endpoint above and choose OAuth as the authentication method.',
  'Sign in with your mail account when Postroom asks.',
  'Choose read access, mail changes and sending separately. Configure your client to ask before write actions.',
]
const isLocal = computed(() => props.url?.startsWith('http:'))

async function copy() {
  if (!props.url) return
  try {
    await navigator.clipboard.writeText(props.url)
    toast.add({ title: 'MCP endpoint copied', icon: 'i-lucide-check' })
  } catch {
    toast.add({ title: 'Copy the endpoint from the field', color: 'warning' })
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
          <span :class="['status-pill', { off: !ready }]"
            ><span class="status-dot" />{{ ready ? 'Ready' : 'Unavailable' }}</span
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
          <dd>Read scopes + optional mail.write and mail.send</dd>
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
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 12px;
}

.tool-group {
  display: grid;
  gap: 4px;
  align-content: start;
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
}
</style>
