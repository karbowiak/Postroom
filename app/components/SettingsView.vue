<script setup lang="ts">
type SettingsStatus = {
  account?: { email?: string }
  embeddings?: { model?: string; dimensions?: number; provider?: string; error?: string | null }
  schedules?: { mail?: string; groupware?: string; embeddings?: string }
}

defineProps<{ status?: SettingsStatus | null }>()
const emit = defineEmits<{ signOut: []; tagsChanged: [] }>()
const route = useRoute()
const router = useRouter()

const sections = [
  {
    value: 'appearance',
    label: 'Appearance',
    icon: 'i-lucide-palette',
    tone: 'violet',
    description: 'Colours, text size and layout. Saved to your account and applied on every device.',
  },
  {
    value: 'mail',
    label: 'Mail',
    icon: 'i-lucide-mail',
    tone: 'blue',
    description: 'Connections, reading, server labels, special folders and outgoing mail.',
  },
  {
    value: 'groupware',
    label: 'Groupware',
    icon: 'i-lucide-calendar-days',
    tone: 'emerald',
    description: 'Calendars and contacts from Nextcloud or any CalDAV and CardDAV provider.',
  },
  {
    value: 'notifications',
    label: 'Notifications',
    icon: 'i-lucide-bell',
    tone: 'blue',
    description: 'New Inbox mail, delivered to this browser.',
  },
  {
    value: 'privacy',
    label: 'Privacy',
    icon: 'i-lucide-shield-check',
    tone: 'sky',
    description: 'External images and tracking content stay blocked until you allow a sender.',
  },
  {
    value: 'ai-provider',
    label: 'AI provider',
    icon: 'i-lucide-cloud',
    tone: 'violet',
    description:
      'Connect Requesty, OpenRouter or another OpenAI-compatible API, and see every model request.',
  },
  {
    value: 'ai',
    label: 'AI tagging',
    icon: 'i-lucide-sparkles',
    tone: 'amber',
    description: 'A model suggests tags, locally or through your AI provider. Manual choices always win.',
  },
  {
    value: 'search',
    label: 'Semantic search',
    icon: 'i-lucide-brain-circuit',
    tone: 'blue',
    description: 'Embeddings let you search by meaning, not just keywords.',
  },
  {
    value: 'tags',
    label: 'Tags & bundles',
    icon: 'i-lucide-tags',
    tone: 'rose',
    description: 'Labels mirrored to your mail server. Bundles appear as shortcuts above the message list.',
  },
  {
    value: 'general',
    label: 'System',
    icon: 'i-lucide-hard-drive',
    tone: 'neutral',
    description: 'The local index, background schedules and your session.',
  },
] as const

const active = computed({
  get: () =>
    sections.find(
      section => section.value === (route.query.section === 'connections' ? 'mail' : route.query.section),
    ) || sections[0],
  set: section => {
    void router.replace({ query: { ...route.query, section: section.value } })
  },
})
</script>

<template>
  <div class="pane-view">
    <aside class="side-nav" aria-label="Settings sections">
      <div class="side-nav-heading">
        <h2>Settings</h2>
        <span :title="status?.account?.email">{{ status?.account?.email }}</span>
      </div>
      <button
        v-for="section in sections"
        :key="section.value"
        :class="['side-nav-item', `tone-${section.tone}`, { active: active.value === section.value }]"
        :aria-current="active.value === section.value ? 'page' : undefined"
        @click="active = section"
      >
        <UIcon :name="section.icon" />
        <span class="side-nav-name">{{ section.label }}</span>
      </button>
    </aside>

    <div class="pane-layout settings-panes">
      <section class="pane" :aria-label="active.label">
        <header class="pane-header settings-header">
          <span :class="['settings-header-icon', `tone-${active.tone}`]"><UIcon :name="active.icon" /></span>
          <div>
            <h1>{{ active.label }}</h1>
            <p>{{ active.description }}</p>
          </div>
          <USelect
            :model-value="active.value"
            :items="sections.map(section => ({ label: section.label, value: section.value }))"
            aria-label="Settings section"
            class="mobile-only settings-mobile-select"
            @update:model-value="value => (active = sections.find(section => section.value === value)!)"
          />
        </header>

        <div class="pane-scroll">
          <div class="settings-body">
            <AppearanceSettings v-if="active.value === 'appearance'" />
            <GroupwareSettings v-else-if="active.value === 'groupware'" />
            <div v-else-if="active.value === 'mail'" class="settings-stack">
              <ConnectionSettings /><MailSettings />
            </div>
            <NotificationSettings v-else-if="active.value === 'notifications'" />
            <div v-else-if="active.value === 'privacy'" class="setting-group"><MailPrivacySettings /></div>
            <AIProviderSettings v-else-if="active.value === 'ai-provider'" />
            <div v-else-if="active.value === 'ai'" class="setting-group"><AISettings /></div>
            <div v-else-if="active.value === 'search'" class="setting-group"><EmbeddingSettings /></div>
            <div v-else-if="active.value === 'tags'" class="setting-group">
              <TagSettings @changed="emit('tagsChanged')" />
            </div>
            <div v-else class="settings-stack">
              <section class="setting-group" aria-labelledby="settings-index">
                <h3 id="settings-index" class="setting-group-title">Local index</h3>
                <dl class="setting-facts">
                  <dt>Database</dt>
                  <dd>SQLite · FTS5 + sqlite-vec</dd>
                  <dt>Embedding runtime</dt>
                  <dd>
                    {{
                      status?.embeddings?.provider === 'Ollama' || !status?.embeddings?.provider
                        ? 'Ollama · local inference'
                        : status.embeddings.provider
                    }}
                  </dd>
                  <dt>Model</dt>
                  <dd>{{ status?.embeddings?.model || '—' }}</dd>
                  <dt>Dimensions</dt>
                  <dd>{{ status?.embeddings?.dimensions || '—' }}</dd>
                </dl>
                <UAlert
                  v-if="status?.embeddings?.error"
                  color="error"
                  :description="status.embeddings.error"
                />
              </section>
              <section class="setting-group" aria-labelledby="settings-schedules">
                <h3 id="settings-schedules" class="setting-group-title">Background work</h3>
                <dl class="setting-facts">
                  <dt>Mail sync</dt>
                  <dd>{{ status?.schedules?.mail }}</dd>
                  <dt>Groupware sync</dt>
                  <dd>{{ status?.schedules?.groupware }}</dd>
                  <dt>Embedding worker</dt>
                  <dd>{{ status?.schedules?.embeddings }}</dd>
                </dl>
              </section>
              <section class="setting-group" aria-labelledby="settings-session">
                <h3 id="settings-session" class="setting-group-title">Session</h3>
                <div class="setting-row">
                  <div class="setting-copy">
                    <strong>{{ status?.account?.email }}</strong>
                    <span>Signed in with your mail account.</span>
                  </div>
                  <UButton variant="soft" color="neutral" icon="i-lucide-log-out" @click="emit('signOut')">
                    Sign out
                  </UButton>
                </div>
              </section>
            </div>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<style>
.settings-panes {
  grid-template-columns: minmax(0, 1fr);
}

.settings-header {
  display: flex;
  gap: 14px;
  align-items: center;
  padding-block: 16px;
}

.settings-header h1 {
  font-size: 18px;
  font-weight: 650;
  color: var(--ui-text-highlighted);
  letter-spacing: -0.015em;
}

.settings-header p {
  margin-top: 2px;
  font-size: 13px;
  color: var(--muted);
}

.settings-header-icon {
  display: grid;
  flex-shrink: 0;
  place-items: center;
  width: 40px;
  height: 40px;
  color: var(--tone);
  background: color-mix(in oklab, var(--tone) 16%, transparent);
  border-radius: 12px;
}

.settings-header-icon .iconify {
  width: 20px;
  height: 20px;
}

.settings-mobile-select {
  margin-left: auto;
}

.settings-body {
  max-width: 820px;
  padding: 22px 24px 40px;
}

@media (width <= 760px) {
  .settings-header {
    flex-wrap: wrap;
    padding-block: 14px;
  }

  .settings-header > div {
    flex: 1 1 0;
    min-width: 0;
  }

  .settings-mobile-select {
    flex-basis: 100%;
    margin-left: 0;
  }

  .settings-body {
    padding: 12px 10px 28px;
  }
}
</style>
