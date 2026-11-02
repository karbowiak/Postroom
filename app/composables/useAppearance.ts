import { useQuery, useQueryCache } from '@pinia/colada'
import {
  accentSource,
  defaultAppearance,
  interfaceFonts,
  interfaceScales,
  readingFonts,
  type Appearance,
} from '#shared/appearance'
import { schemeStylesheet } from '#shared/schemes'
import { createLatestQueue } from '~/utils/latest-queue'
import { interfaceFontFiles } from '~/utils/font-files'

// One save queue per browser tab; edits only happen client-side.
let queue: ReturnType<typeof createLatestQueue<Appearance, { settings: Appearance }>> | undefined

/**
 * The signed-in account's appearance. Server data is cached like other account data, so live
 * events refresh it, but unsaved local edits always take precedence (see useAppearanceStore).
 */
export function useAppearance() {
  const request = useRequestFetch()
  const cache = useQueryCache()
  const store = useAppearanceStore()
  const toast = useToast()
  const { data: session } = useNuxtData<{ user?: { accountId?: string } }>('auth-session')
  const key = [session.value?.user?.accountId || '', 'appearance']
  const query = useQuery({
    key,
    query: () =>
      request<{ settings: Appearance }>('/api/settings/appearance').then(response => response.settings),
    staleTime: 60_000,
  })
  const appearance = computed<Appearance>(() => ({
    ...defaultAppearance,
    ...(store.pending || query.data.value),
  }))

  if (import.meta.client) {
    queue ??= createLatestQueue(
      (value: Appearance) =>
        $fetch<{ settings: Appearance }>('/api/settings/appearance', { method: 'PUT', body: value }),
      {
        delay: 350,
        onSaved: (_value, { settings }) => {
          // Drop refetches that started before this save landed, then hand back to server data.
          cache.cancelQueries({ key })
          cache.setQueryData(key, settings)
          store.pending = null
          store.state = 'saved'
        },
        onError: () => {
          store.pending = null
          store.state = 'error'
          toast.add({ title: 'Could not save appearance', color: 'error' })
        },
      },
    )
  }

  /** Apply changes immediately and save them in the background. */
  function update(changes: Partial<Appearance>) {
    const next = { ...appearance.value, ...changes }
    store.pending = next
    store.state = 'saving'
    queue?.push(next)
  }
  return { appearance, update, state: computed(() => store.state), query }
}

/**
 * Applies appearance to <html> and <head>. It renders on the server, so the first paint is
 * already themed: the scheme stylesheet covers both modes and Nuxt color mode picks one.
 */
export function useAppearanceHead(appearance: Ref<Appearance>) {
  useHead(() => {
    const value = appearance.value
    const source = accentSource(value)
    return {
      htmlAttrs: {
        'data-accent': source ? 'source' : 'scheme',
        'data-density': value.density,
        'data-corners': value.corners,
        'data-depth': value.depth,
        'data-motion': value.motion,
        style: [
          source ? `--accent-source: ${source}` : '',
          `--font-sans: ${interfaceFonts[value.font].stack}`,
          `--reading-font: ${readingFonts[value.readingFont].stack}`,
          `--reading-size: ${value.readingSize}px`,
          `--ui-zoom: ${interfaceScales[value.scale]}`,
          `--glow-strength: ${value.glow / 100}`,
        ]
          .filter(Boolean)
          .join('; '),
      },
      style: [{ key: 'postroom-scheme', innerHTML: schemeStylesheet(value.schemeDark, value.schemeLight) }],
      link: interfaceFontFiles[value.font].map(href => ({
        key: `font-${href}`,
        rel: 'preload',
        as: 'font',
        type: 'font/woff2',
        href,
        crossorigin: '',
      })),
    }
  })
}
