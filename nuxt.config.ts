import { defaultPageMetadata, privateRobots } from './shared/page-metadata'

export default defineNuxtConfig({
  compatibilityDate: '2026-10-30',
  modules: ['@nuxt/ui', '@nuxtjs/mcp-toolkit', '@pinia/nuxt', '@pinia/colada-nuxt', '@nuxt/eslint'],
  css: ['~/assets/main.css'],
  devtools: { enabled: false },
  // Keep shared-module paths absolute until Nitro bundles the production server.
  vite: {
    optimizeDeps: { include: ['@simplewebauthn/browser'] },
    environments: {
      ssr: { build: { rolldownOptions: { makeAbsoluteExternalsRelative: false } } },
    },
  },
  ui: { fonts: false },
  // Bundle every icon the app names, so icons that first render on the client (menus, live states)
  // don't wait on the icon API and pop in. Names also live in TypeScript (sections, presets).
  icon: { clientBundle: { scan: { globInclude: ['app/**/*.{vue,ts}', 'shared/**/*.ts'] } } },
  colorMode: { preference: 'system', fallback: 'dark' },
  app: {
    head: {
      title: defaultPageMetadata.title,
      htmlAttrs: { lang: 'en' },
      meta: [
        { name: 'description', content: defaultPageMetadata.description },
        { name: 'robots', content: privateRobots },
        { name: 'application-name', content: 'Postroom' },
        {
          name: 'viewport',
          content:
            'width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content',
        },
      ],
      link: [
        { rel: 'icon', type: 'image/svg+xml', href: '/icons/postroom.svg' },
        { rel: 'manifest', href: '/manifest.webmanifest' },
        { rel: 'apple-touch-icon', href: '/icons/postroom-192.png' },
      ],
    },
  },
  routeRules: {
    '/notifications-sw.js': { headers: { 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' } },
  },
  nitro: {
    preset: 'node-server',
    experimental: { tasks: true, asyncContext: true, websocket: true },
    scheduledTasks:
      process.env.POSTROOM_BACKGROUND_TASKS === 'false'
        ? {}
        : {
            // The scheduler only queues due work; queue workers started in server/plugins/startup.ts run it.
            '* * * * *': ['queue:schedule'],
            '17 * * * *': ['maintenance'],
          },
    externals: { external: ['bun'] },
  },
})
