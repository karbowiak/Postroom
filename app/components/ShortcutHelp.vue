<script setup lang="ts">
import { computed } from 'vue'
import { shortcuts, type ShortcutGroup } from '~/composables/useHotkeys'
import { useModifierKey } from '~/composables/useModifierKey'

const open = defineModel<boolean>('open', { default: false })
const mod = useModifierKey()

const names: Record<string, string> = {
  Escape: 'Esc',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  shift: 'Shift',
  ctrl: 'Ctrl',
  alt: 'Alt',
}
const order: ShortcutGroup[] = ['Navigation', 'Mail', 'Calendar', 'Search', 'General']
// Alternative bindings for one action (J and Shift+↓) share a row.
const groups = computed(() =>
  order.map(title => {
    const rows: { description: string; combos: string[][] }[] = []
    for (const item of shortcuts.filter(entry => entry.group === title)) {
      const combo = item.keys.split(' ').flatMap(step =>
        step
          .split('+')
          .map(part => (part === 'mod' ? mod.value : (names[part] ?? part.toUpperCase())))
          .concat('then'),
      )
      combo.pop()
      const row = rows.find(entry => entry.description === item.description)
      if (row) row.combos.push(combo)
      else rows.push({ description: item.description, combos: [combo] })
    }
    return { title, rows }
  }),
)
</script>

<template>
  <PostroomModal
    v-model:open="open"
    close
    title="Keyboard shortcuts"
    description="Shortcuts work anywhere except while typing in a field or with a dialog open."
    :ui="{ content: 'shortcut-help-panel' }"
  >
    <template #body>
      <div class="shortcut-groups">
        <section v-for="group in groups" :key="group.title" class="shortcut-group">
          <h3 class="card-title">{{ group.title }}</h3>
          <ul>
            <li v-for="row in group.rows" :key="row.description">
              <span>{{ row.description }}</span>
              <span class="shortcut-combos">
                <template v-for="(combo, comboIndex) in row.combos" :key="comboIndex">
                  <span v-if="comboIndex" class="shortcut-or">or</span>
                  <span class="shortcut-combo">
                    <template v-for="(key, keyIndex) in combo" :key="keyIndex">
                      <span v-if="key === 'then'" class="shortcut-then">then</span>
                      <UKbd v-else>{{ key }}</UKbd>
                    </template>
                  </span>
                </template>
              </span>
            </li>
          </ul>
        </section>
      </div>
    </template>
  </PostroomModal>
</template>

<style>
.shortcut-help-panel {
  max-width: 640px;
  background: var(--card-solid);
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
}

.shortcut-groups {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 20px 28px;
}

.shortcut-group .card-title {
  padding-bottom: 8px;
  margin-bottom: 6px;
  font-size: var(--text-label);
  font-weight: 650;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.05em;
  border-bottom: 1px solid var(--line);
}

.shortcut-group li {
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  padding: 4px 0;
  font-size: var(--text-small);
  color: var(--ui-text);
}

.shortcut-combos,
.shortcut-combo {
  display: inline-flex;
  flex-shrink: 0;
  gap: 4px;
  align-items: center;
}

.shortcut-then,
.shortcut-or {
  font-size: var(--text-label);
  color: var(--muted);
}

.shortcut-or {
  margin: 0 2px;
}

@media (width <= 640px) {
  .shortcut-groups {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
