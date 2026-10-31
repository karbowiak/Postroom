export default defineNuxtConfig({
  compatibilityDate: '2026-10-30',
  modules: ['@nuxt/ui', '@nuxtjs/mcp-toolkit', '@pinia/nuxt', '@pinia/colada-nuxt', '@nuxt/eslint'],
  css: ['~/assets/main.css'],
  devtools: { enabled: false },
  // Keep shared-module paths absolute until Nitro bundles the production server.
  vite: {
    environments: {
      ssr: { build: { rolldownOptions: { makeAbsoluteExternalsRelative: false } } },
    },
  },
  ui: { fonts: false },
  colorMode: { preference: 'system', fallback: 'dark' },
  app: {
    head: {
      title: 'Postroom',
      htmlAttrs: { lang: 'en' },
      link: [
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
    scheduledTasks: {
      '*/5 * * * *': ['sync:mail'],
      '* * * * *': ['sync:dav', 'embeddings:process', 'ai:classify', 'mail:keywords', 'mail:outbox'],
      '17 * * * *': ['maintenance'],
    },
    externals: { external: ['bun:sqlite', 'sqlite-vec'] },
  },
})
