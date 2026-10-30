export default defineNuxtConfig({
  compatibilityDate: '2026-10-30',
  modules: ['@nuxt/ui', '@nuxtjs/mcp-toolkit', '@pinia/nuxt', '@pinia/colada-nuxt', '@nuxt/eslint'],
  css: ['~/assets/main.css', '~/assets/theme.css'],
  devtools: { enabled: false },
  ui: { fonts: false },
  colorMode: { preference: 'system', fallback: 'dark' },
  app: { head: { title: 'Postroom', htmlAttrs: { lang: 'en' } } },
  nitro: {
    preset: 'node-server',
    experimental: { tasks: true, asyncContext: true, websocket: true },
    scheduledTasks: {
      '*/5 * * * *': ['sync:mail', 'sync:dav'],
      '* * * * *': ['embeddings:process', 'ai:classify'],
      '17 * * * *': ['maintenance'],
    },
    externals: { external: ['bun:sqlite', 'sqlite-vec'] },
  },
})
