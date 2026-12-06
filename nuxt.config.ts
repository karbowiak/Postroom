import { defineNuxtConfig } from 'nuxt/config'
import { defaultPageMetadata, privateRobots } from './shared/page-metadata'

export default defineNuxtConfig({
  compatibilityDate: '2026-10-30',
  modules: ['@nuxt/ui', '@nuxtjs/mcp-toolkit', '@pinia/nuxt', '@pinia/colada-nuxt', '@nuxt/eslint'],
  // The endpoint checks origins at runtime in server/middleware/oauth-cors.ts.
  mcp: { security: { allowedOrigins: '*' } },
  css: ['~/assets/main.css'],
  devtools: { enabled: false },
  // Keep shared-module paths absolute until Nitro bundles the production server.
  vite: {
    // Serve even small font subsets as same-origin assets under font-src 'self'.
    build: { assetsInlineLimit: file => (/\.woff2?$/i.test(file) ? false : undefined) },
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
      // Sets the cascade layer order before any stylesheet names a layer. Otherwise the first layered rule
      // the browser meets sets it, and a component's `@layer postroom` that arrives before main.css (inlined
      // in production, swapped in by Vite in dev) puts Postroom's rules below Tailwind's.
      style: [
        {
          key: 'layer-order',
          innerHTML: '@layer properties, theme, base, components, utilities, postroom;',
          tagPriority: 'critical',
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
    // Includes public files served directly by the Nuxt dev server.
    '/**': {
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Permissions-Policy':
          'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), bluetooth=(), publickey-credentials-get=(self), publickey-credentials-create=(self), clipboard-write=(self)',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin',
        'X-Frame-Options': 'DENY',
        'X-Robots-Tag': privateRobots,
      },
    },
    '/notifications-sw.js': { headers: { 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' } },
  },
  hooks: {
    'nitro:config'(nitro) {
      // The dev server answers static GETs before Nitro runs its runtime HSTS hook.
      const headers = nitro.routeRules?.['/**']?.headers
      if (nitro.dev && headers && process.env.PUBLIC_URL?.startsWith('https:')) {
        headers['Strict-Transport-Security'] = 'max-age=31536000'
      }
    },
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
