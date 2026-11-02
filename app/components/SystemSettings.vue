<script setup lang="ts">
import { useAccountQuery } from '../composables/useAccountQuery'
import { useLiveSubscription } from '../composables/useLiveSubscription'
import type { SystemInfo } from '../utils/system-info'
import { formatFullDateTime } from '../utils/dates'
import type { InstanceUsage } from '../../shared/system-info'

type Status = {
  account?: { id?: string; email?: string }
  embeddings?: { model?: string; dimensions?: number; provider?: string; error?: string | null }
  classification?: { enabled?: boolean; model?: string }
  schedules?: { mail?: string; groupware?: string; embeddings?: string }
}

/** 'user': your own data, under Profile. 'admin': the whole server, under Administration → System. */
const props = withDefaults(defineProps<{ status?: Status | null; scope?: 'user' | 'admin' }>(), {
  status: null,
  scope: 'user',
})
const admin = props.scope === 'admin'
const usage = admin
  ? useAccountQuery('admin-system', request => request<InstanceUsage>('/api/admin/system')).data
  : ref<InstanceUsage | null>(null)
const {
  data: info,
  refetch: refresh,
  error,
  asyncStatus: requestStatus,
} = useAccountQuery('system-info', request => request<SystemInfo>('/api/system'))
useLiveSubscription('system')

const number = (value?: number | null) => (value == null ? '—' : value.toLocaleString('en-GB'))
const milliseconds = (value?: number | null) =>
  value == null ? '—' : value.toFixed(value < 1 ? 2 : 1) + ' ms'
// The same text on the server and in the browser, whose date libraries punctuate differently.
const timestamp = (value?: string | null) => (value ? formatFullDateTime(value) : 'Not recorded')
function bytes(value = 0) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let size = value
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit++
  }
  return `${size.toFixed(size < 10 && unit ? 1 : 0)} ${units[unit]}`
}
function duration(seconds = 0) {
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor((seconds % 86_400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  if (days) return `${days}d ${hours}h`
  if (hours) return `${hours}h ${minutes}m`
  return `${minutes}m`
}

const semantic = computed(() => {
  const counts = info.value?.counts
  if (!counts?.chunks) return 0
  return Math.min(100, Math.round((counts.vectors / counts.chunks) * 1000) / 10)
})
const storage = computed(() => {
  const s = info.value?.storage
  if (!s) return []
  return [
    { label: 'Mail, groupware & settings', value: s.data, tone: 'blue' },
    { label: 'Search & other indexes', value: s.indexes, tone: 'sky' },
    { label: 'Vectors & vector indexes', value: s.vectors, tone: 'violet' },
    { label: 'Accounts & sessions', value: s.registry, tone: 'amber' },
  ].filter(part => part.value > 0)
})
</script>

<template>
  <div class="settings-stack system-settings">
    <div v-if="error" class="system-feedback" role="alert">
      <p>
        {{
          info
            ? 'System information could not be refreshed. Showing the last snapshot.'
            : 'System information could not be loaded.'
        }}
      </p>
      <UButton color="neutral" variant="soft" :loading="requestStatus === 'loading'" @click="refresh()"
        >Try again</UButton
      >
    </div>
    <p v-else-if="!info" role="status" class="settings-note">Loading system information…</p>
    <template v-if="info && admin">
      <div class="system-tiles">
        <div class="system-tile tone-emerald">
          <span class="system-tile-label"><UIcon name="i-lucide-users" />Users</span>
          <strong>{{ number(usage?.totals.users) }}</strong>
          <span>{{ number(usage?.totals.accounts) }} connected accounts</span>
        </div>
        <div class="system-tile tone-blue">
          <span class="system-tile-label"><UIcon name="i-lucide-mail" />Mail</span>
          <strong>{{ number(usage?.totals.messages) }}</strong>
          <span>messages across all users</span>
        </div>
        <div class="system-tile tone-violet">
          <span class="system-tile-label"><UIcon name="i-lucide-database" />Database</span>
          <strong>{{ bytes(usage?.database) }}</strong>
          <span>PostgreSQL on disk</span>
        </div>
        <div class="system-tile tone-amber">
          <span class="system-tile-label"><UIcon name="i-lucide-activity" />Uptime</span>
          <strong>{{ duration(info?.runtime.uptime) }}</strong>
          <span>{{ info?.runtime.name }} {{ info?.runtime.version }}</span>
        </div>
      </div>

      <section v-if="usage" class="setting-group" aria-labelledby="system-users">
        <h3 id="system-users" class="setting-group-title">Usage by user</h3>
        <div class="usage-table-wrap">
          <table class="usage-table">
            <thead>
              <tr>
                <th scope="col">User</th>
                <th scope="col">Accounts</th>
                <th scope="col">Messages</th>
                <th scope="col">Events &amp; contacts</th>
                <th scope="col">Storage</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="user in usage.users" :key="user.id" :class="{ muted: user.disabled }">
                <th scope="row">
                  {{ user.name || user.email
                  }}<span v-if="user.name" class="muted usage-email">{{ user.email }}</span>
                </th>
                <td>{{ number(user.mailAccounts + user.groupwareAccounts) }}</td>
                <td>{{ number(user.messages) }}</td>
                <td>{{ number(user.items) }}</td>
                <td>{{ bytes(user.storage) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="settings-note muted">
          Storage is estimated per user; the database also holds shared indexes.
        </p>
      </section>
    </template>
    <template v-if="info">
      <div v-if="!admin" class="system-tiles">
        <div class="system-tile tone-emerald">
          <span class="system-tile-label"><UIcon name="i-lucide-mail" />Mail index</span>
          <strong>{{ number(info?.counts.messages) }}</strong>
          <span>messages in {{ number(info?.counts.mailboxes) }} folders</span>
        </div>
        <div class="system-tile tone-blue">
          <span class="system-tile-label"><UIcon name="i-lucide-brain-circuit" />Semantic index</span>
          <strong>{{ semantic }}%</strong>
          <span>{{ number(info?.counts.vectors) }} of {{ number(info?.counts.chunks) }} chunks</span>
          <div
            class="meter"
            role="progressbar"
            :aria-valuenow="semantic"
            aria-valuemin="0"
            aria-valuemax="100"
          >
            <span :style="{ transform: `scaleX(${semantic / 100})` }" />
          </div>
        </div>
        <div class="system-tile tone-violet">
          <span class="system-tile-label"><UIcon name="i-lucide-database" />Storage</span>
          <strong>{{ bytes(info.storage.database) }}</strong>
          <span>Your account</span>
        </div>
      </div>

      <section v-if="!admin" class="setting-group" aria-labelledby="system-storage">
        <h3 id="system-storage" class="setting-group-title">Storage</h3>
        <div class="storage-bar" aria-hidden="true">
          <span
            v-for="part in storage"
            :key="part.label"
            :class="`tone-${part.tone}`"
            :style="{ flexGrow: part.value }"
          />
        </div>
        <dl class="storage-legend">
          <div v-for="part in storage" :key="part.label" :class="`tone-${part.tone}`">
            <dt><span class="legend-dot" />{{ part.label }}</dt>
            <dd>{{ bytes(part.value) }}</dd>
          </div>
        </dl>
        <p class="settings-note muted">Estimated account usage.</p>
      </section>

      <section v-if="admin" class="setting-group" aria-labelledby="system-postgres">
        <h3 id="system-postgres" class="setting-group-title">
          PostgreSQL <span class="muted">{{ info.postgres.version }}</span>
        </h3>
        <div class="system-grid postgres-grid">
          <div>
            <h4>Connection</h4>
            <dl class="setting-facts">
              <dt>Driver</dt>
              <dd>{{ info.postgres.driver }}</dd>
              <dt>Connection pool</dt>
              <dd>{{ number(info.postgres.poolLimit) }} maximum</dd>
              <dt>In progress</dt>
              <dd>{{ number(info.postgres.activity.active) }} calls</dd>
              <dt>Peak concurrency</dt>
              <dd>{{ number(info.postgres.activity.peak) }} calls</dd>
            </dl>
          </div>
          <div>
            <h4>Your database activity</h4>
            <dl class="setting-facts">
              <dt>Completed calls</dt>
              <dd>{{ number(info.postgres.activity.calls) }}</dd>
              <dt>Mean round trip</dt>
              <dd>{{ milliseconds(info.postgres.activity.meanTimeMs) }}</dd>
              <dt>Slowest round trip</dt>
              <dd>{{ milliseconds(info.postgres.activity.maxTimeMs) }}</dd>
              <dt>Failed calls</dt>
              <dd>{{ number(info.postgres.activity.failed) }}</dd>
              <dt>Tracking since</dt>
              <dd>{{ timestamp(info.postgres.activity.since) }}</dd>
            </dl>
          </div>
        </div>
        <details class="postgres-details">
          <summary>Extensions &amp; schema</summary>
          <dl class="setting-facts">
            <dt>Schema migrations</dt>
            <dd>
              {{ number(info.postgres.migrations.applied) }} applied
              <span class="muted"
                >·
                {{
                  info.postgres.migrations.pending
                    ? info.postgres.migrations.pending + ' pending'
                    : 'up to date'
                }}</span
              >
            </dd>
            <dt>Last migration</dt>
            <dd>{{ timestamp(info.postgres.migrations.lastAppliedAt) }}</dd>
            <dt>Extensions</dt>
            <dd class="postgres-extensions">
              <span v-for="extension in info.postgres.extensions" :key="extension.name"
                ><code>{{ extension.name }}</code> <span class="muted">{{ extension.version }}</span></span
              >
            </dd>
          </dl>
        </details>
      </section>

      <div v-if="!admin" class="system-grid">
        <section class="setting-group" aria-labelledby="system-index">
          <h3 id="system-index" class="setting-group-title">Index &amp; AI</h3>
          <dl class="setting-facts">
            <dt>Database</dt>
            <dd>PostgreSQL {{ info?.engines.postgres || '' }} · Full-text search</dd>
            <dt>Vector search</dt>
            <dd>pgvector {{ info?.engines.pgvector || '' }}</dd>
            <dt>Embeddings</dt>
            <dd>
              {{ status?.embeddings?.model || '—' }}
              <span class="muted"
                >·
                {{
                  status?.embeddings?.provider === 'Ollama' || !status?.embeddings?.provider
                    ? 'local Ollama'
                    : status.embeddings.provider
                }}
                · {{ status?.embeddings?.dimensions || '—' }} dimensions</span
              >
            </dd>
            <dt>Tagging</dt>
            <dd>
              {{ status?.classification?.enabled ? status.classification.model : 'Off' }}
              <span class="muted"
                >· {{ number(info?.counts.tags) }} tags · {{ number(info?.counts.tagged) }} tagged</span
              >
            </dd>
            <dt>AI requests</dt>
            <dd>{{ number(info?.counts.aiRequests) }} <span class="muted">in the last 30 days</span></dd>
          </dl>
          <UAlert v-if="status?.embeddings?.error" color="error" :description="status.embeddings.error" />
        </section>

        <section class="setting-group" aria-labelledby="system-groupware">
          <h3 id="system-groupware" class="setting-group-title">Calendars &amp; contacts</h3>
          <dl class="setting-facts">
            <dt>Calendars</dt>
            <dd>
              {{ number(info?.counts.calendars) }}
              <span class="muted">· {{ number(info?.counts.events) }} events</span>
            </dd>
            <dt>Address books</dt>
            <dd>
              {{ number(info?.counts.addressBooks) }}
              <span class="muted">· {{ number(info?.counts.contacts) }} contacts</span>
            </dd>
          </dl>
        </section>
      </div>

      <QueueHealth v-if="admin" :groupware-schedule="status?.schedules?.groupware" />

      <section v-if="admin" class="setting-group" aria-labelledby="system-runtime">
        <h3 id="system-runtime" class="setting-group-title">Server</h3>
        <dl class="setting-facts">
          <dt>Runtime</dt>
          <dd>
            {{ info?.runtime.name }} {{ info?.runtime.version }}
            <span class="muted">· {{ info?.runtime.platform }}</span>
          </dd>
          <dt>Memory</dt>
          <dd>
            {{ bytes(info?.runtime.memory.rss) }}
            <span class="muted"
              >used · {{ bytes(info?.runtime.memory.total) }} on the machine ·
              {{ info?.runtime.cpus }} cores</span
            >
          </dd>
          <dt>Version</dt>
          <dd>
            {{ info?.app.version
            }}<span v-if="info?.app.commit" class="muted">
              · {{ info.app.commit.branch || 'detached' }} @ <code>{{ info.app.commit.sha }}</code></span
            >
          </dd>
        </dl>
      </section>
    </template>
  </div>
</template>

<style scoped>
.usage-table-wrap {
  overflow-x: auto;
}

.usage-table {
  width: 100%;
  font-size: 13px;
  border-collapse: collapse;
}

.usage-table th,
.usage-table td {
  padding: 8px 10px;
  text-align: right;
  white-space: nowrap;
  border-bottom: 1px solid var(--line);
}

.usage-table th:first-child {
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
  text-align: left;
}

.usage-table thead th {
  font-size: 12px;
  font-weight: 500;
  color: var(--muted);
}

.usage-email {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12px;
  font-weight: 400;
}

.system-tiles {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 12px;
}

.system-tile {
  display: grid;
  gap: 4px;
  align-content: start;
  padding: 14px 16px;
  font-size: 12px;
  color: var(--muted);
  background: color-mix(in oklab, var(--subtle) 40%, transparent);
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
}

.system-tile strong {
  font-size: 24px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--ui-text-highlighted);
  letter-spacing: -0.02em;
}

.system-tile-label {
  display: flex;
  gap: 7px;
  align-items: center;
  font-weight: 600;
}

.system-tile-label .iconify {
  color: var(--tone);
}

.system-tile .meter {
  margin-top: 4px;
}

.storage-bar {
  display: flex;
  gap: 2px;
  height: 12px;
  margin: 10px 0 12px;
  overflow: hidden;
  background: var(--subtle);
  border-radius: 999px;
}

.storage-bar span {
  flex-basis: 0;
  min-width: 3px;
  background: var(--tone);
}

.storage-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 20px;
  margin-bottom: 8px;
  font-size: 12px;
}

.storage-legend div {
  display: flex;
  gap: 8px;
  align-items: center;
}

.storage-legend dt {
  display: flex;
  gap: 6px;
  align-items: center;
  color: var(--muted);
}

.storage-legend dd {
  font-variant-numeric: tabular-nums;
  color: var(--ui-text-highlighted);
}

.system-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr));
  gap: 16px;
  align-items: start;
}

.system-feedback {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
  align-items: center;
  justify-content: space-between;
}

.postgres-grid {
  gap: 20px 32px;
  margin-block: 12px;
}

.postgres-grid h4 {
  margin-bottom: 4px;
  font-size: 13px;
  font-weight: 600;
}

.postgres-details {
  padding-top: 14px;
  margin-top: 16px;
  border-top: 1px solid var(--line);
}

.postgres-details summary {
  width: fit-content;
  margin-bottom: 8px;
  font-size: 13px;
  cursor: pointer;
}

.postgres-details summary:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 4px;
  border-radius: var(--radius-control);
}

.postgres-extensions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 18px;
}

.system-settings dd {
  overflow-wrap: anywhere;
}

/* Local copies: the shared meter and legend styles only load with the Activity page. */
.meter {
  height: 6px;
  overflow: hidden;
  background: var(--subtle);
  border-radius: 999px;
}

.meter span {
  display: block;
  height: 100%;
  background: var(--tone);
  border-radius: inherit;
  transform-origin: left;
}

.legend-dot {
  width: 8px;
  height: 8px;
  background: var(--tone);
  border-radius: 50%;
}

code {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 12px;
}
</style>
