<script setup lang="ts">
import { personHue } from '~/utils/people'
import { ref, watch, useTemplateRef } from 'vue'
defineProps<{ id: string; disabled?: boolean; placeholder?: string }>()
const value = defineModel<string>({ default: '' })
const split = (text: string) =>
  text
    .split(/[,;\n]/)
    .map(item => item.trim())
    .filter(Boolean)
const chips = ref(split(value.value))
const pending = ref('')
const input = useTemplateRef<HTMLInputElement>('input')
let emitted = value.value
watch(value, next => {
  if (next !== emitted) {
    chips.value = split(next)
    pending.value = ''
  }
})
function update() {
  emitted = [...chips.value, ...(pending.value.trim() ? [pending.value.trim()] : [])].join(', ')
  value.value = emitted
}
function commit() {
  if (!pending.value.trim()) return
  chips.value.push(...split(pending.value))
  pending.value = ''
  update()
}
function change() {
  const parts = pending.value.split(/[,;\n]/)
  if (parts.length > 1) {
    chips.value.push(
      ...parts
        .slice(0, -1)
        .map(part => part.trim())
        .filter(Boolean),
    )
    pending.value = parts.at(-1) || ''
  }
  update()
}
function key(event: KeyboardEvent) {
  if (['Enter', ',', ';'].includes(event.key)) {
    event.preventDefault()
    commit()
  } else if (event.key === 'Backspace' && !pending.value && chips.value.length) {
    pending.value = chips.value.pop()!
    update()
  }
}
function remove(index: number) {
  chips.value.splice(index, 1)
  update()
  input.value?.focus()
}
</script>
<template>
  <div class="composer-recipients" @click="input?.focus()">
    <span
      v-for="(recipient, index) in chips"
      :key="index"
      class="composer-recipient"
      :style="personHue(recipient.replace(/.*<|>.*/g, '') || recipient)"
      ><span class="composer-recipient-dot" aria-hidden="true" /><span>{{ recipient }}</span
      ><button v-if="!disabled" type="button" :aria-label="`Remove ${recipient}`" @click.stop="remove(index)">
        <UIcon name="i-lucide-x" /></button></span
    ><input
      :id="id"
      ref="input"
      v-model="pending"
      :disabled="disabled"
      :placeholder="chips.length ? '' : placeholder"
      type="text"
      inputmode="email"
      autocomplete="off"
      :spellcheck="false"
      @input="change"
      @keydown="key"
      @blur="commit"
    />
  </div>
</template>
<style>
.composer-recipients {
  display: flex;
  flex: 1;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  min-width: 0;
  min-height: 32px;
  cursor: text;
}

.composer-recipient {
  display: inline-flex;
  gap: 4px;
  align-items: center;
  max-width: 100%;
  padding: 4px 8px;
  font-size: var(--text-small);
  line-height: 1.4;
  color: var(--ui-text-highlighted);
  background: oklch(var(--avatar-l) var(--avatar-c) var(--avatar-h, 160) / 16%);
  border-radius: 6px;
}

.composer-recipient > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.composer-recipient button {
  display: grid;
  flex-shrink: 0;
  place-items: center;
  color: var(--muted);
}

.composer-recipient .iconify {
  width: 13px;
  height: 13px;
}

.composer-recipients input {
  flex: 1;
  width: 140px;
  min-width: 140px;
  padding: 4px 0;
  font-size: var(--text-body);
  color: var(--ui-text-highlighted);
  outline: none;
  background: transparent;
  border: 0;
}

.composer-recipients:focus-within {
  outline: 1px solid color-mix(in oklab, var(--accent) 45%, transparent);
  outline-offset: 4px;
  border-radius: 4px;
}
</style>
