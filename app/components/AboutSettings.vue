<script setup lang="ts">
import type { SystemInfo } from '../utils/system-info'
import { useAccountQuery } from '../composables/useAccountQuery'

const { data: info } = useAccountQuery('system-info', request => request<SystemInfo>('/api/system'))

const features = [
  {
    icon: 'i-lucide-mail',
    tone: 'emerald',
    title: 'Mail',
    text: 'Any IMAP account, kept in a fast local index with live push, drafts, outbox and undo.',
  },
  {
    icon: 'i-lucide-calendar-days',
    tone: 'sky',
    title: 'Calendar & contacts',
    text: 'Nextcloud or any CalDAV and CardDAV server, edited in place without losing fields.',
  },
  {
    icon: 'i-lucide-search',
    tone: 'blue',
    title: 'Search',
    text: 'PostgreSQL full-text search plus semantic search by meaning across your whole archive.',
  },
  {
    icon: 'i-lucide-sparkles',
    tone: 'amber',
    title: 'AI tagging',
    text: 'Local Ollama or a provider you choose suggests tags. Your own decisions always win.',
  },
  {
    icon: 'i-lucide-plug',
    tone: 'violet',
    title: 'MCP server',
    text: 'Agents can read and act on your mail, calendar and contacts through OAuth-scoped tools.',
  },
]
const principles = [
  'Self-hosted: your mail index, vectors and settings live in PostgreSQL on your own server.',
  'Credentials and API keys are encrypted at rest and never shown back in full.',
  'Remote images and trackers stay blocked until you allow a sender.',
  'Nothing is sent to an AI provider unless you connect one and choose it.',
]
</script>

<template>
  <div class="settings-stack about-settings">
    <section class="about-hero">
      <span class="about-logo"><UIcon name="i-lucide-mail-open" /></span>
      <div>
        <h2>{{ info?.app.name || 'Postroom' }}</h2>
        <p>Your mail, calendar and contacts in one self-hosted place, ready for you and your AI agents.</p>
        <div class="about-version">
          <UBadge variant="subtle" color="primary">Version {{ info?.app.version || '…' }}</UBadge>
          <UBadge v-if="info?.app.commit" variant="subtle" color="neutral"
            >{{ info.app.commit.branch || 'commit' }} · {{ info.app.commit.sha }}</UBadge
          >
          <UBadge v-if="info" variant="subtle" color="neutral"
            >{{ info.runtime.name }} {{ info.runtime.version }}</UBadge
          >
        </div>
      </div>
    </section>

    <section class="setting-group" aria-labelledby="about-features">
      <h3 id="about-features" class="setting-group-title">What it does</h3>
      <div class="about-features">
        <div
          v-for="feature in features"
          :key="feature.title"
          :class="['about-feature', `tone-${feature.tone}`]"
        >
          <span class="about-feature-icon"><UIcon :name="feature.icon" /></span>
          <div>
            <strong>{{ feature.title }}</strong>
            <p>{{ feature.text }}</p>
          </div>
        </div>
      </div>
    </section>

    <section class="setting-group" aria-labelledby="about-privacy">
      <h3 id="about-privacy" class="setting-group-title">How it treats your data</h3>
      <ul class="about-principles">
        <li v-for="item in principles" :key="item"><UIcon name="i-lucide-check" />{{ item }}</li>
      </ul>
    </section>

    <section class="setting-group" aria-labelledby="about-stack">
      <h3 id="about-stack" class="setting-group-title">Built with</h3>
      <div class="about-stack">
        <span v-for="item in info?.stack || []" :key="item.name" class="about-chip"
          >{{ item.name }}<span v-if="item.version" class="muted">{{ item.version }}</span></span
        >
      </div>
      <p class="settings-note muted">Press <kbd>?</kbd> anywhere for keyboard shortcuts.</p>
    </section>
  </div>
</template>

<style scoped>
.about-hero {
  display: flex;
  gap: 18px;
  align-items: center;
  padding: 22px;
  background:
    radial-gradient(circle at 0% 0%, color-mix(in oklab, var(--accent) 22%, transparent), transparent 60%),
    color-mix(in oklab, var(--subtle) 40%, transparent);
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
}

.about-logo {
  display: grid;
  flex-shrink: 0;
  place-items: center;
  width: 64px;
  height: 64px;
  color: var(--ui-bg);
  background: linear-gradient(135deg, var(--accent), color-mix(in oklab, var(--accent) 55%, #000));
  border-radius: 18px;
  box-shadow: 0 10px 30px -12px var(--accent);
}

.about-logo .iconify {
  width: 32px;
  height: 32px;
}

.about-hero h2 {
  font-size: 24px;
  font-weight: 700;
  color: var(--ui-text-highlighted);
  letter-spacing: -0.02em;
}

.about-hero p {
  max-width: 56ch;
  margin-top: 4px;
  font-size: 13px;
  line-height: 1.55;
  color: var(--muted);
}

.about-version {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 12px;
}

.about-features {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 4px 20px;
  padding-bottom: 8px;
}

.about-feature {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  padding: 10px 0;
}

.about-feature-icon {
  display: grid;
  flex-shrink: 0;
  place-items: center;
  width: 32px;
  height: 32px;
  color: var(--tone);
  background: color-mix(in oklab, var(--tone) 15%, transparent);
  border-radius: 9px;
}

.about-feature strong {
  font-size: 13px;
  color: var(--ui-text-highlighted);
}

.about-feature p {
  margin-top: 2px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--muted);
}

.about-principles {
  display: grid;
  gap: 8px;
  padding: 4px 0 12px;
  margin: 0;
  list-style: none;
}

.about-principles li {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  font-size: 13px;
  line-height: 1.5;
}

.about-principles .iconify {
  flex-shrink: 0;
  margin-top: 3px;
  color: var(--accent);
}

.about-stack {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 4px 0 10px;
}

.about-chip {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  padding: 3px 10px;
  font-size: 12px;
  background: var(--subtle);
  border: 1px solid var(--line);
  border-radius: 999px;
}

kbd {
  padding: 0 5px;
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
  border: 1px solid var(--line);
  border-radius: 4px;
}

@media (width <= 640px) {
  .about-hero {
    flex-direction: column;
    align-items: flex-start;
  }
}
</style>
