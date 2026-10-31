import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { Appearance } from '#shared/appearance'

/**
 * Appearance edits that have not been confirmed by the server yet. While one exists it is what
 * the interface shows, so refetches triggered by our own earlier saves cannot roll it back.
 */
export const useAppearanceStore = defineStore('appearance', () => {
  const pending = ref<Appearance | null>(null)
  const state = ref<'idle' | 'saving' | 'saved' | 'error'>('idle')
  return { pending, state }
})
