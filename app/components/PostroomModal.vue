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
const sharedUi = computed(() => ({
  ...props.ui,
  overlay: ['postroom-modal-backdrop', props.ui?.overlay].filter(Boolean).join(' '),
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
</style>
