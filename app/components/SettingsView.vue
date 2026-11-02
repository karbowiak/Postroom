<script setup lang="ts">
import { settingsGroups, settingsSections, settingsSection } from '../utils/settings-sections'
type SettingsStatus = {
  account?: { email?: string }
  embeddings?: { model?: string; dimensions?: number; provider?: string; error?: string | null }
  classification?: { enabled?: boolean; model?: string }
  schedules?: { mail?: string; groupware?: string; embeddings?: string }
}

defineProps<{ status?: SettingsStatus | null }>()
const emit = defineEmits<{ signOut: []; tagsChanged: [] }>()
const route = useRoute()
const router = useRouter()

const { data: session } = useNuxtData<{ user?: { role?: string } }>('auth-session')
const isAdmin = computed(() => session.value?.user?.role === 'admin')
// Administration is listed (and reachable) only for administrators; the API enforces it regardless.
const sections = computed(() =>
  settingsSections.filter(section => section.group !== 'admin' || isAdmin.value),
)
const groups = computed(() =>
  settingsGroups
    .map(group => ({ ...group, sections: sections.value.filter(section => section.group === group.value) }))
    .filter(group => group.sections.length),
)
const about = settingsSections.find(section => section.value === 'about')!
const active = computed({
  get: () => {
    const section = settingsSection(route.query.section)
    return sections.value.includes(section) ? section : sections.value[0]!
  },
  set: section => {
    void router.replace({ query: { ...route.query, section: section.value } })
  },
})
// The phone menu keeps the same groups, with About last.
const menuItems = computed<{ label: string; value?: string; type?: 'label' }[][]>(() => [
  ...groups.value.map(group => [
    { type: 'label' as const, label: group.label },
    ...group.sections.map(section => ({ label: section.label, value: section.value })),
  ]),
  [{ label: about.label, value: about.value }],
])
</script>

<template>
  <div class="pane-view">
    <aside class="side-nav settings-nav" aria-label="Settings sections">
      <div class="side-nav-heading">
        <h2>Settings</h2>
        <span :title="status?.account?.email">{{ status?.account?.email }}</span>
      </div>
      <nav v-for="group in groups" :key="group.value" :aria-label="group.label" class="settings-nav-group">
        <div class="side-nav-section">{{ group.label }}</div>
        <button
          v-for="section in group.sections"
          :key="section.value"
          :class="['side-nav-item', `tone-${section.tone}`, { active: active.value === section.value }]"
          :aria-current="active.value === section.value ? 'page' : undefined"
          @click="active = section"
        >
          <UIcon :name="section.icon" />
          <span class="side-nav-name">{{ section.label }}</span>
        </button>
      </nav>
      <nav class="settings-nav-group settings-nav-about" :aria-label="about.label">
        <button
          :class="['side-nav-item', `tone-${about.tone}`, { active: active.value === about.value }]"
          :aria-current="active.value === about.value ? 'page' : undefined"
          @click="active = about"
        >
          <UIcon :name="about.icon" />
          <span class="side-nav-name">{{ about.label }}</span>
        </button>
      </nav>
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
            :items="menuItems"
            aria-label="Settings section"
            class="mobile-only settings-mobile-select"
            @update:model-value="value => (active = sections.find(section => section.value === value)!)"
          />
        </header>

        <div :key="active.value" class="pane-scroll">
          <Suspense>
            <template #default>
              <div class="settings-body">
                <div v-if="active.value === 'profile'" class="settings-stack">
                  <AccountSettings part="profile" />
                  <AppearanceSettings />
                  <SystemSettings :status="status" />
                </div>
                <AccountSettings v-else-if="active.value === 'security'" part="security" />
                <AccountSettings
                  v-else-if="active.value === 'sessions'"
                  part="sessions"
                  @sign-out="emit('signOut')"
                />
                <div v-else-if="active.value === 'accounts'" class="settings-stack">
                  <ConnectionSettings /><GroupwareSettings /><MailSettings />
                </div>
                <NotificationSettings v-else-if="active.value === 'notifications'" />
                <div v-else-if="active.value === 'privacy'" class="setting-group">
                  <MailPrivacySettings />
                </div>
                <AIProviderSettings v-else-if="active.value === 'ai-provider'" />
                <div v-else-if="active.value === 'ai'" class="setting-group"><AISettings /></div>
                <div v-else-if="active.value === 'search'" class="setting-group"><EmbeddingSettings /></div>
                <div v-else-if="active.value === 'tags'" class="setting-group">
                  <TagSettings @changed="emit('tagsChanged')" />
                </div>
                <SystemSettings v-else-if="active.value === 'system'" scope="admin" :status="status" />
                <AdminSettings v-else-if="active.value === 'users'" part="users" />
                <AdminSettings v-else-if="active.value === 'audit'" part="audit" />
                <AboutSettings v-else />
              </div>
            </template>
            <template #fallback>
              <div class="settings-body settings-loading" role="status">
                <UIcon name="i-lucide-loader-circle" class="animate-spin" />
                Loading {{ active.label.toLowerCase() }} settings…
              </div>
            </template>
          </Suspense>
        </div>
      </section>
    </div>
  </div>
</template>

<style>
.settings-nav-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 10px;
}

/* About sits at the very bottom of the menu. */
.settings-nav-about {
  padding-top: 10px;
  margin-top: auto;
}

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

.settings-loading {
  display: flex;
  gap: 8px;
  align-items: center;
  color: var(--muted);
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
