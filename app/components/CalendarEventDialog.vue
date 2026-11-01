<script setup lang="ts">
import {
  type CalendarEvent,
  addDays,
  dayLabel,
  eventDuration,
  eventMoment,
  zonedToIso,
} from '~/utils/calendar'
import type { EventDraft } from '~/composables/useCalendarEditing'
import { useCalendarHues } from '../composables/useCalendarHues'

/** `allDay` and `time` only shape a new event: an all-day event, or one starting at that HH:MM. */
const props = defineProps<{ event: CalendarEvent | null; day: string; allDay?: boolean; time?: string }>()
const emit = defineEmits<{ saved: [event: CalendarEvent]; deleted: [] }>()
const open = defineModel<boolean>('open', { default: false })
const { calendars, writableCalendars, save, remove } = useCalendarEditing()

type Form = {
  calendarId: number
  summary: string
  location: string
  description: string
  allDay: boolean
  startDay: string
  startTime: string
  endDay: string
  endTime: string
}
const form = ref<Form>(blank())
const busy = ref(false)
const confirming = ref(false)
const isNew = computed(() => !props.event)
const calendar = computed(() =>
  (calendars.value || []).find(item => item.id === (props.event?.calendarId ?? form.value.calendarId)),
)
const editable = computed(() =>
  isNew.value ? writableCalendars.value.length > 0 : !!calendar.value?.writable,
)
/** A repeating event is edited as a series; moving its dates from one occurrence would shift them all. */
const datesLocked = computed(() => !!props.event?.recurring)
/** With several accounts, same-named calendars are told apart by their account. */
const calendarChoices = computed(() => {
  const several = new Set(writableCalendars.value.map(item => item.accountId)).size > 1
  return writableCalendars.value.map(item => ({
    label: several && item.accountLabel ? `${item.name} · ${item.accountLabel}` : item.name,
    value: item.id,
  }))
})
const calendarName = computed(() => props.event?.calendar || calendar.value?.name || 'Calendar')
const { hueOf } = useCalendarHues()
const calendarHueValue = computed(() =>
  props.event ? hueOf(props.event) : hueOf(calendar.value?.id ?? form.value.calendarId),
)

function blank(): Form {
  return {
    calendarId: writableCalendars.value[0]?.id || 0,
    summary: '',
    location: '',
    description: '',
    allDay: !!props.allDay,
    startDay: props.day,
    startTime: props.time || '09:00',
    endDay: props.day,
    endTime: plusHour(props.time || '09:00'),
  }
}
function plusHour(clock: string) {
  const [hours, minutes] = clock.split(':').map(Number) as [number, number]
  return `${String(Math.min(hours + 1, 23)).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
}
function fromEvent(event: CalendarEvent): Form {
  const start = eventMoment(event.start)
  const end = eventMoment(event.end)
  return {
    calendarId: event.calendarId || 0,
    summary: event.summary,
    location: event.location,
    description: event.description,
    allDay: event.allDay,
    startDay: start.day,
    startTime: start.clock || '09:00',
    // All-day ends are exclusive on the wire but inclusive in the form.
    endDay: event.allDay ? addDays(end.day, -1) : end.day,
    endTime: end.clock || '10:00',
  }
}
watch(
  () => [open.value, props.event?.id, props.day, props.allDay, props.time],
  () => {
    if (!open.value) return
    form.value = props.event ? fromEvent(props.event) : blank()
    confirming.value = false
  },
  { immediate: true },
)
watch(writableCalendars, list => {
  if (isNew.value && !form.value.calendarId && list[0]) form.value.calendarId = list[0].id
})

function draft(): EventDraft {
  const value = form.value
  const base = {
    calendarId: value.calendarId,
    summary: value.summary.trim(),
    location: value.location.trim(),
    description: value.description,
    allDay: value.allDay,
  }
  return value.allDay
    ? { ...base, start: value.startDay, end: addDays(value.endDay, 1) }
    : {
        ...base,
        start: zonedToIso(value.startDay, value.startTime),
        end: zonedToIso(value.endDay, value.endTime),
      }
}
const problem = computed(() => {
  if (!form.value.summary.trim()) return 'Add a title.'
  if (isNew.value && !form.value.calendarId) return 'Choose a calendar.'
  const { start, end } = draft()
  if (form.value.allDay ? end <= start : Date.parse(end) <= Date.parse(start)) {
    return 'The end must be after the start.'
  }
  return ''
})
/** Moving the start keeps the end after it, so the event never ends before it begins. */
watch(
  () => [form.value.startDay, form.value.startTime],
  () => {
    if (form.value.endDay < form.value.startDay) form.value.endDay = form.value.startDay
    if (
      !form.value.allDay &&
      form.value.endDay === form.value.startDay &&
      form.value.endTime <= form.value.startTime
    ) {
      const [hours, minutes] = form.value.startTime.split(':').map(Number) as [number, number]
      form.value.endTime = `${String(Math.min(hours + 1, 23)).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
    }
  },
)

async function submit() {
  if (problem.value || busy.value) return
  busy.value = true
  const value = draft()
  // Repeating events keep their dates; only the details change.
  const body = datesLocked.value ? { ...value, start: undefined, end: undefined, allDay: undefined } : value
  const saved = await save(body as EventDraft, props.event?.objectId)
  busy.value = false
  if (saved) {
    emit('saved', saved)
    open.value = false
  }
}
async function destroy(occurrence: boolean) {
  if (!props.event) return
  busy.value = true
  const done = await remove(props.event, occurrence)
  busy.value = false
  if (done) {
    emit('deleted')
    open.value = false
  }
}
</script>

<template>
  <PostroomModal
    v-model:open="open"
    :title="isNew ? 'New event' : form.summary || 'Event'"
    description="Create or edit a calendar event. Changes save to your calendar provider."
    :ui="{
      content: 'cal-dialog-panel',
      header: 'cal-dialog-header',
      body: 'cal-dialog-body',
      description: 'sr-only',
      wrapper: 'cal-dialog-heading-wrap',
    }"
  >
    <template #title>
      <span class="cal-dialog-heading" :style="{ '--cal-h': calendarHueValue }">
        <UIcon :name="isNew ? 'i-lucide-calendar-plus' : 'i-lucide-calendar-days'" />
        {{ isNew ? 'New event' : editable ? 'Edit event' : 'Event' }}
      </span>
    </template>
    <template #actions>
      <div class="cal-dialog-actions">
        <template v-if="!isNew && editable">
          <template v-if="!confirming">
            <UButton
              icon="i-lucide-trash-2"
              variant="ghost"
              color="error"
              :disabled="busy"
              @click="confirming = true"
              >Delete</UButton
            >
          </template>
          <template v-else>
            <UButton
              v-if="event?.recurring"
              size="sm"
              variant="soft"
              color="error"
              :loading="busy"
              @click="destroy(true)"
              >This occurrence</UButton
            >
            <UButton size="sm" color="error" :loading="busy" @click="destroy(false)">{{
              event?.recurring ? 'Whole series' : 'Confirm delete'
            }}</UButton>
            <UButton size="sm" variant="ghost" color="neutral" @click="confirming = false">Cancel</UButton>
          </template>
        </template>
        <UButton
          v-if="editable"
          icon="i-lucide-check"
          :loading="busy"
          :disabled="!!problem"
          :title="problem || undefined"
          @click="submit"
          >{{ isNew ? 'Create' : 'Save' }}</UButton
        >
      </div>
    </template>
    <template #close
      ><UButton
        icon="i-lucide-x"
        variant="ghost"
        color="neutral"
        aria-label="Close without saving"
        :disabled="busy"
    /></template>
    <template #body>
      <form class="cal-dialog-grid" :style="{ '--cal-h': calendarHueValue }" @submit.prevent="submit">
        <section class="cal-dialog-main">
          <input
            v-model="form.summary"
            class="cal-dialog-title"
            placeholder="Add a title"
            aria-label="Title"
            maxlength="500"
            :disabled="!editable"
          />
          <div class="cal-dialog-row">
            <UIcon name="i-lucide-clock" />
            <div class="cal-dialog-when">
              <div class="cal-dialog-times">
                <UInput
                  v-model="form.startDay"
                  type="date"
                  aria-label="Start date"
                  :disabled="!editable || datesLocked"
                />
                <UInput
                  v-if="!form.allDay"
                  v-model="form.startTime"
                  type="time"
                  aria-label="Start time"
                  :disabled="!editable || datesLocked"
                />
                <span class="muted">to</span>
                <UInput
                  v-model="form.endDay"
                  type="date"
                  aria-label="End date"
                  :disabled="!editable || datesLocked"
                />
                <UInput
                  v-if="!form.allDay"
                  v-model="form.endTime"
                  type="time"
                  aria-label="End time"
                  :disabled="!editable || datesLocked"
                />
              </div>
              <label class="cal-dialog-switch">
                <USwitch v-model="form.allDay" :disabled="!editable || datesLocked" aria-label="All day" />
                All day
              </label>
              <p v-if="datesLocked" class="cal-dialog-note">
                <UIcon name="i-lucide-repeat" />This event repeats. Title, place and notes change every
                occurrence; dates are kept.
              </p>
            </div>
          </div>
          <div class="cal-dialog-row">
            <UIcon name="i-lucide-map-pin" />
            <UInput
              v-model="form.location"
              placeholder="Add a location"
              aria-label="Location"
              class="w-full"
              :disabled="!editable"
            />
          </div>
          <div class="cal-dialog-row">
            <UIcon name="i-lucide-calendar" />
            <USelect
              v-if="isNew || editable"
              v-model="form.calendarId"
              :items="calendarChoices"
              aria-label="Calendar"
              class="w-64"
            />
            <span v-else class="cal-dialog-calendar"><span class="cal-dot" />{{ event?.calendar }}</span>
          </div>
          <div class="cal-dialog-row cal-dialog-notes">
            <UIcon name="i-lucide-align-left" />
            <textarea
              v-model="form.description"
              class="cal-dialog-description"
              placeholder="Add notes"
              aria-label="Notes"
              :disabled="!editable"
            />
          </div>
        </section>

        <aside class="cal-dialog-aside" aria-label="Details">
          <h3>Details</h3>
          <dl>
            <dt>Calendar</dt>
            <dd><span class="cal-dot" />{{ calendarName }}</dd>
            <dt>When</dt>
            <dd>
              {{ dayLabel(form.startDay) }}
              <template v-if="!form.allDay"> · {{ form.startTime }}–{{ form.endTime }}</template>
              <template v-else> · All day</template>
            </dd>
            <template v-if="event && !event.allDay && eventDuration(event)">
              <dt>Duration</dt>
              <dd>{{ eventDuration(event) }}</dd>
            </template>
            <dt>Repeats</dt>
            <dd>{{ event?.recurring ? 'Yes' : 'No' }}</dd>
            <dt>Time zone</dt>
            <dd>{{ event?.floating ? 'Floating' : 'Europe/Copenhagen' }}</dd>
          </dl>
          <a
            v-if="form.location"
            class="cal-dialog-map"
            :href="`https://www.openstreetmap.org/search?query=${encodeURIComponent(form.location)}`"
            target="_blank"
            rel="noopener noreferrer"
            ><UIcon name="i-lucide-map" />Open location in map</a
          >
          <p v-if="!editable" class="cal-dialog-note">
            <UIcon name="i-lucide-lock" />This calendar is read only.
          </p>
          <p v-else-if="problem" class="cal-dialog-note">{{ problem }}</p>
        </aside>
        <button type="submit" hidden />
      </form>
    </template>
  </PostroomModal>
</template>

<style>
.cal-dialog-panel {
  width: min(960px, calc(100vw - 24px));
  max-width: 960px;
  container-type: inline-size;
}

.cal-dialog-header {
  background: linear-gradient(180deg, color-mix(in oklab, var(--accent) 9%, transparent), transparent);
}

.cal-dialog-heading {
  display: flex;
  gap: 12px;
  align-items: center;
  font-size: 16px;
  font-weight: 600;
}

.cal-dialog-heading > .iconify {
  box-sizing: content-box;
  width: 19px;
  height: 19px;
  padding: 7px;
  color: oklch(25% 0.06 var(--cal-h));
  background: linear-gradient(135deg, oklch(78% 0.15 var(--cal-h)), oklch(72% 0.14 calc(var(--cal-h) + 35)));
  border-radius: 9px;
}

/* Title on the left, actions pushed to the right of the header. */
.cal-dialog-heading-wrap {
  flex: 1;
  min-width: 0;
}

.cal-dialog-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.cal-dialog-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 250px;
  gap: 16px;
}

.cal-dialog-main {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 4px;
  min-width: 0;
  padding: 16px 18px;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
}

.cal-dialog-title {
  width: 100%;
  padding: 6px 0 12px;
  margin-bottom: 8px;
  font-size: 22px;
  font-weight: 650;
  color: var(--ui-text-highlighted);
  outline: none;
  background: transparent;
  border: 0;
  border-bottom: 1px solid var(--line);
}

.cal-dialog-title::placeholder {
  color: var(--muted);
}

.cal-dialog-row {
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr);
  gap: 14px;
  align-items: flex-start;
  padding: 10px 0;
}

.cal-dialog-row > :not(.iconify) {
  min-width: 0;
  max-width: 100%;
}

.cal-dialog-row > .iconify {
  flex-shrink: 0;
  width: 18px;
  height: 18px;
  margin-top: 8px;
  color: var(--muted);
}

.cal-dialog-when {
  display: grid;
  flex: 1;
  gap: 10px;
  min-width: 0;
}

.cal-dialog-times {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.cal-dialog-switch {
  display: inline-flex;
  gap: 8px;
  align-items: center;
  min-height: 44px;
  font-size: 13px;
  color: var(--ui-text);
}

.cal-dialog-calendar {
  display: inline-flex;
  gap: 8px;
  align-items: center;
  padding-top: 6px;
  font-size: 14px;
}

.cal-dialog-description {
  flex: 1;
  width: 100%;
  min-width: 0;
  min-height: 180px;
  padding: 10px 12px;
  font-family: var(--reading-font);
  font-size: var(--reading-size);
  line-height: 1.6;
  color: var(--ui-text-highlighted);
  resize: vertical;
  outline: none;
  background: var(--subtle);
  border: 1px solid var(--line);
  border-radius: var(--radius-row);
}

.cal-dialog-description:focus-visible {
  border-color: var(--selected-ring);
}

.cal-dialog-aside {
  align-self: start;
  min-width: 0;
  padding: 16px;
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
}

.cal-dialog-aside h3 {
  margin-bottom: 10px;
  font-size: 11px;
  font-weight: 600;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}

.cal-dialog-aside dl {
  display: grid;
  gap: 4px;
  font-size: 13px;
}

.cal-dialog-aside dt {
  margin-top: 6px;
  font-size: 11px;
  color: var(--muted);
}

.cal-dialog-aside dd {
  display: flex;
  gap: 6px;
  align-items: center;
  color: var(--ui-text-highlighted);
  overflow-wrap: anywhere;
}

.cal-dialog-map {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  margin-top: 14px;
  font-size: 13px;
  color: var(--accent);
}

.cal-dialog-note {
  display: flex;
  gap: 6px;
  align-items: flex-start;
  margin-top: 12px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--muted);
}

.cal-dialog-note .iconify {
  flex-shrink: 0;
  margin-top: 2px;
}

@container (width <= 760px) {
  .cal-dialog-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

@container (width <= 480px) {
  .cal-dialog-panel .cal-dialog-header {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 8px;
  }

  .cal-dialog-panel .cal-dialog-heading-wrap {
    grid-area: 1 / 1;
  }

  .cal-dialog-panel .cal-dialog-header > button {
    grid-area: 1 / 2;
  }

  .cal-dialog-panel .cal-dialog-actions {
    grid-row: 2;
    grid-column: 1 / -1;
    justify-content: flex-end;
  }
}
</style>
