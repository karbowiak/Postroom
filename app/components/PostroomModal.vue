<script setup lang="ts">
import type { ModalProps } from '@nuxt/ui'
import type { DialogContentEmits } from 'reka-ui'
import { computed } from 'vue'
defineOptions({ inheritAttrs: false })
const props = withDefaults(
  defineProps<{
    title?: string
    description?: string
    ui?: ModalProps['ui']
    close?: ModalProps['close']
    content?: ModalProps['content']
    closeOnOutside?: boolean
  }>(),
  { closeOnOutside: true },
)
const open = defineModel<boolean>('open', { default: false })
const join = (...names: unknown[]) => names.filter(Boolean).join(' ')
// Every dialog shares one surface, header and footer; a caller's classes add to them.
const sharedUi = computed(() => ({
  ...props.ui,
  overlay: join('postroom-modal-backdrop', props.ui?.overlay),
  content: join('postroom-modal-panel', props.ui?.content),
  header: join('postroom-modal-header', props.ui?.header),
  footer: join('postroom-modal-footer', props.ui?.footer),
}))
const modalContent = computed(() => ({
  ...props.content,
  onInteractOutside: (event: DialogContentEmits['interactOutside'][0]) => {
    if (!props.closeOnOutside) event.preventDefault()
    props.content?.onInteractOutside?.(event)
  },
}))
</script>
<template>
  <UModal
    v-model:open="open"
    v-bind="$attrs"
    :title="title"
    :description="description"
    :close="close"
    :content="modalContent"
    :ui="sharedUi"
    ><template v-for="(_, name) in $slots" #[name]="slotProps"
      ><slot :name="name" v-bind="slotProps || {}" /></template
  ></UModal>
</template>
<style>
.postroom-modal-backdrop {
  background: rgb(4 8 9 / 45%);
  backdrop-filter: blur(8px) saturate(1.2);
}

/* One dialog surface: the same fill, outline, corners, depth and spacing everywhere. */
.postroom-modal-panel {
  background: var(--card-solid);
  border: 1px solid var(--line);
  border-radius: var(--radius-dialog);
  box-shadow: var(--dialog-shadow);
}

.postroom-modal-header {
  min-height: 60px;
  padding: 14px 24px;
  background: none;
  border-bottom: 1px solid var(--line);
}

.postroom-modal-footer {
  padding: 12px 24px;
  border-top: 1px solid var(--line);
}

/* Footer actions: secondary ones on the left, the main action on the right. */
.dialog-actions {
  display: flex;
  flex: 1;
  gap: 8px;
  align-items: center;
}

.dialog-actions-spacer {
  flex: 1;
}
</style>
