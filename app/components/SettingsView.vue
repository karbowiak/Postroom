<script setup lang="ts">
import { settingsGroups, settingsPath, settingsSections, settingsSection } from '../utils/settings-sections'
import { useNavMotion } from '~/composables/useNavMotion'
type SettingsStatus = {
  account?: { email?: string }
  embeddings?: { model?: string; dimensions?: number; provider?: string; error?: string | null }
  classification?: { enabled?: boolean; model?: string }
  schedules?: { mail?: string; groupware?: string; embeddings?: string }
}

defineProps<{ status?: SettingsStatus | null }>()
const emit = defineEmits<{ signOut: [] }>()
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
/** At /settings a phone shows only the menu; a wider screen shows the first page beside it. */
const atMenu = computed(() => !route.path.split('/')[2])
const motion = useNavMotion(() => !atMenu.value)
const active = computed({
  get: () => {
    const section = settingsSection(route.path.split('/')[2])
    return sections.value.includes(section) ? section : sections.value[0]!
  },
  set: section => {
    // Each section is a step in history, so Back returns to the previous section or the menu.
    const path = settingsPath(section.value)
    if (path !== route.path) void router.push(path)
  },
})
</script>

<template>
  <div :class="['pane-view', 'settings-view', { 'at-menu': atMenu }, motion && `nav-${motion}`]">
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
          <UIcon name="i-lucide-chevron-right" class="settings-nav-chevron" />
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
          <UIcon name="i-lucide-chevron-right" class="settings-nav-chevron" />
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
          <NuxtLink to="/settings" class="settings-back"
            ><UIcon name="i-lucide-chevron-left" />Settings</NuxtLink
          >
        </header>

        <div :key="active.value" class="pane-scroll">
          <Suspense>
            <template #default>
              <div class="settings-body">
                <div v-if="active.value === 'profile'" class="settings-stack">
                  <ProfileSettings />
                  <SystemSettings :status="status" />
                </div>
                <AppearanceSettings v-else-if="active.value === 'appearance'" />
                <div v-else-if="active.value === 'notifications'" class="settings-stack">
                  <NotificationSettings />
                  <DesktopStartupSettings />
                </div>
                <div v-else-if="active.value === 'security'" class="settings-stack">
                  <SecuritySettings />
                  <SessionSettings @sign-out="emit('signOut')" />
                </div>
                <AccountsSettings v-else-if="active.value === 'accounts'" />
                <div v-else-if="active.value === 'mail'" class="settings-stack">
                  <MailSettings />
                  <MailPrivacySettings />
                  <MailPublicKeySettings />
                </div>
                <GroupwarePreferences v-else-if="active.value === 'calendar'" />
                <TagSettings v-else-if="active.value === 'tags'" />
                <AIProviderSettings v-else-if="active.value === 'ai-provider'" />
                <AISettings v-else-if="active.value === 'ai'" />
                <EmbeddingSettings v-else-if="active.value === 'search'" />
                <McpSettings v-else-if="active.value === 'mcp'" />
                <AdminUsersSettings v-else-if="active.value === 'users'" />
                <AuditLogSettings v-else-if="active.value === 'audit'" />
                <SystemSettings v-else-if="active.value === 'system'" scope="admin" :status="status" />
                <AboutSettings v-else />
              </div>
            </template>
            <template #fallback>
              <div class="settings-body settings-loading">
                <RowSkeleton :rows="4" lead="none" :lines="2" class="setting-group-body" />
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
  font-size: var(--text-title);
  font-weight: 650;
  color: var(--ui-text-highlighted);
  letter-spacing: -0.015em;
}

.settings-header p {
  margin-top: 2px;
  font-size: var(--text-small);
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

.settings-loading .row-skeleton-row {
  padding-inline: 0;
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

  .settings-body {
    padding: 12px 10px 28px;
  }
}

.settings-nav-chevron,
.settings-back {
  display: none;
}

/* Phone: /settings is the menu, each section is its own page with a way back. */
@media (width < 700px) {
  .adaptive-shell .settings-view.at-menu {
    display: block;
    overflow-y: auto;
  }

  .adaptive-shell .settings-view.at-menu > .settings-nav {
    position: static;
    display: flex;
    flex-direction: column;
    gap: 18px;
    width: 100%;
    max-width: none;
    padding: 12px 16px 32px;
    overflow-y: auto;
    background: transparent;
    border: 0;
  }

  .adaptive-shell .settings-view.at-menu > .settings-panes,
  .adaptive-shell .settings-view:not(.at-menu) > .settings-nav {
    display: none;
  }

  .settings-view.at-menu .side-nav-heading {
    padding: 4px 4px 0;
  }

  .settings-view.at-menu .side-nav-heading h2 {
    font-size: var(--text-page);
    font-weight: 700;
  }

  /* Each group is one rounded list with lines between its rows. */
  .settings-view.at-menu .settings-nav-group {
    display: flex;
    flex-direction: column;
    gap: 0;
  }

  .settings-view.at-menu .settings-nav-group > .side-nav-section {
    padding: 0 4px 6px;
  }

  .settings-view.at-menu .settings-nav-group > .side-nav-item {
    min-height: 52px;
    padding: 0 14px;
    margin: 0;
    font-size: var(--text-lead);
    background: var(--card-solid, var(--ui-bg-elevated));
    border: 0;
    border-radius: 0;
  }

  .settings-view.at-menu .settings-nav-group > .side-nav-item + .side-nav-item {
    box-shadow: 0 -1px 0 var(--line);
  }

  .settings-view.at-menu .settings-nav-group > .side-nav-item:first-of-type {
    border-top-left-radius: var(--radius-card);
    border-top-right-radius: var(--radius-card);
  }

  .settings-view.at-menu .settings-nav-group > .side-nav-item:last-of-type {
    border-bottom-right-radius: var(--radius-card);
    border-bottom-left-radius: var(--radius-card);
  }

  .settings-view.at-menu .side-nav-item.active {
    font-weight: inherit;
    outline: 0;
    background: var(--card-solid, var(--ui-bg-elevated));
    box-shadow: none;
  }

  .settings-view.at-menu .settings-nav-group > .side-nav-item.active + .side-nav-item,
  .settings-view.at-menu .settings-nav-group > .side-nav-item + .side-nav-item.active {
    box-shadow: 0 -1px 0 var(--line);
  }

  .settings-view.at-menu .settings-nav-chevron {
    display: block;
    margin-left: auto;
    color: var(--muted);
  }

  /* A section page: a back link, then its title and description. */
  .adaptive-shell .settings-view:not(.at-menu) .settings-header {
    flex-flow: column nowrap;
    gap: 6px;
    align-items: stretch;
    padding: 10px 16px 12px;
  }

  .adaptive-shell .settings-view:not(.at-menu) .settings-header > div {
    flex: none;
  }

  .settings-view .settings-header .settings-header-icon {
    display: none;
  }

  .settings-view .settings-header h1 {
    font-size: var(--text-page);
    font-weight: 700;
  }

  .settings-back {
    display: inline-flex;
    gap: 2px;
    align-items: center;
    align-self: flex-start;
    order: -1;
    font-size: var(--text-body);
    font-weight: 500;
    color: var(--accent);
  }
}
</style>
