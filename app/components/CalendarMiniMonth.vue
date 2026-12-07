<script setup lang="ts">
import { addMonths, isoWeek, monthGrid, monthLabel } from '~/utils/calendar'

/** A compact month for jumping around, with its own paging (after Apple Calendar's sidebar). */
const props = defineProps<{ month: string; selected: string; today: string; busy: Set<string> }>()
const emit = defineEmits<{ select: [day: string] }>()
const shown = ref(props.month)
watch(
  () => props.month,
  value => {
    shown.value = value
  },
)
const weeks = computed(() => {
  const days = monthGrid(shown.value)
  return Array.from({ length: 6 }, (_, week) => days.slice(week * 7, week * 7 + 7))
})
</script>

<template>
  <section class="mini-month" aria-label="Jump to a date">
    <header>
      <UButton
        icon="i-lucide-chevron-left"
        variant="ghost"
        color="neutral"
        size="xs"
        aria-label="Previous month"
        @click="shown = addMonths(shown, -1)"
      />
      <strong>{{ monthLabel(shown) }}</strong>
      <UButton
        icon="i-lucide-chevron-right"
        variant="ghost"
        color="neutral"
        size="xs"
        aria-label="Next month"
        @click="shown = addMonths(shown, 1)"
      />
    </header>
    <div class="mini-month-grid" role="grid">
      <span class="mini-month-label" aria-hidden="true" />
      <span
        v-for="(name, column) in ['M', 'T', 'W', 'T', 'F', 'S', 'S']"
        :key="column"
        class="mini-month-label"
        >{{ name }}</span
      >
      <template v-for="week in weeks" :key="week[0]">
        <span class="mini-month-week" aria-hidden="true">{{ isoWeek(week[0]!) }}</span>
        <button
          v-for="day in week"
          :key="day"
          type="button"
          :class="{
            outside: !day.startsWith(shown),
            today: day === today,
            selected: day === selected,
            busy: busy.has(day),
          }"
          :aria-label="day"
          :aria-current="day === today ? 'date' : undefined"
          @click="emit('select', day)"
        >
          {{ Number(day.slice(8, 10)) }}
        </button>
      </template>
    </div>
  </section>
</template>

<style>
.mini-month {
  padding: 14px 4px 4px;
  margin-top: auto;
  border-top: 1px solid var(--line);
}

.mini-month header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
}

.mini-month header strong {
  font-size: var(--text-meta);
  font-weight: 600;
  color: var(--ui-text-highlighted);
}

.mini-month-grid {
  display: grid;
  grid-template-columns: 18px repeat(7, minmax(0, 1fr));
  gap: 2px 0;
  text-align: center;
}

.mini-month-label {
  padding-bottom: 4px;
  font-size: var(--text-tiny);
  font-weight: 600;
  color: var(--muted);
}

.mini-month-week {
  align-self: center;
  font-size: var(--text-tiny);
  font-variant-numeric: tabular-nums;
  color: var(--muted);
  opacity: 0.6;
}

.mini-month-grid button {
  position: relative;
  justify-self: center;
  width: 24px;
  height: 24px;
  font-size: var(--text-label);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--ui-text-highlighted);
  cursor: pointer;
  border-radius: 999px;
}

.mini-month-grid button:hover {
  background: var(--hover);
}

.mini-month-grid button.outside {
  color: var(--muted);
  opacity: 0.6;
}

.mini-month-grid button.busy::after {
  position: absolute;
  bottom: 2px;
  left: 50%;
  width: 3px;
  height: 3px;
  content: '';
  background: var(--accent);
  border-radius: 50%;
  translate: -50% 0;
}

.mini-month-grid button.selected {
  box-shadow: inset 0 0 0 1.5px var(--accent);
}

.mini-month-grid button.today {
  font-weight: 700;
  color: var(--on-accent);
  background: var(--grad);
}

.mini-month-grid button.today::after {
  background: var(--on-accent);
}
</style>
