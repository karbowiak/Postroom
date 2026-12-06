// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createSSRApp, computed, defineComponent, h } from 'vue'
import { renderToString } from '@vue/server-renderer'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createRouter, createMemoryHistory, useRoute } from 'vue-router'
import { useSeoMeta } from '@unhead/vue'
import { createHead as createClientHead, renderDOMHead } from '@unhead/vue/client'
import { createHead as createServerHead } from '@unhead/vue/server'
import { createError } from 'h3'
import { requestEvent, responseHeader } from './helpers/http'
import App from '../app/app.vue'
import { usePageMetadata } from '../app/composables/usePageMetadata'
import { pageMetadata } from '../app/utils/page-metadata'
import { settingsSections } from '../app/utils/settings-sections'
import { defaultPageMetadata, privateRobots } from '../shared/page-metadata'
import security from '../server/middleware/security'
import { databaseIsReady } from '../server/lib/database-ready'
// No plugins run here, so nothing migrates: the middleware may proceed at once.
databaseIsReady()

vi.mock('../server/lib/auth', () => ({
  requireOrigin: vi.fn(),
  requireSession: () => {
    throw createError({ statusCode: 401, message: 'Sign in required' })
  },
}))

let wrapper: VueWrapper | undefined
beforeEach(() => {
  document.head.innerHTML = ''
  vi.stubGlobal('computed', computed)
  vi.stubGlobal('useRoute', useRoute)
  vi.stubGlobal('useSeoMeta', useSeoMeta)
  vi.stubGlobal('usePageMetadata', usePageMetadata)
})
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  vi.unstubAllGlobals()
  document.head.innerHTML = ''
})

describe('Private page metadata', () => {
  it('names every workspace view and mailbox without app branding', () => {
    for (const [path, title] of Object.entries({
      '/login': 'Sign in',
      '/oauth/consent': 'Connect an assistant',
      '/mail/inbox': 'Inbox',
      '/mail/all': 'All mail',
      '/mail/sent': 'Sent',
      '/mail/junk': 'Junk',
      '/mail/deleted': 'Deleted',
      '/mail/archive': 'Archive',
      '/mail/review': 'Needs review',
      '/mail/drafts': 'Drafts',
      '/mail/outbox': 'Outbox',
      '/mail/42': 'Message',
      '/mail/bundle/3/inbox': 'Inbox',
      '/calendar': 'Calendar',
      '/calendar/42': 'Calendar event',
      '/contacts': 'Contacts',
      '/contacts/42': 'Contact',
      '/connect': 'MCP',
      '/activity': 'Activity',
    })) {
      const metadata = pageMetadata(path)
      expect(metadata.title, path).toBe(title)
      expect(metadata.description, path).not.toContain('Postroom')
      expect(metadata.description.length, path).toBeGreaterThan(15)
    }
  })

  it('shares Settings section names, descriptions, aliases and fallback with the interface', () => {
    for (const section of settingsSections) {
      expect(pageMetadata('/settings', { section: section.value })).toEqual({
        title: `${section.label} · Settings`,
        description: section.description,
      })
    }
    // Links from before the menu was regrouped land on the page that now holds that content.
    for (const [old, now] of [
      ['connections', 'accounts'],
      ['mail', 'accounts'],
      ['groupware', 'accounts'],
      ['account', 'profile'],
      ['appearance', 'profile'],
      ['general', 'system'],
      ['admin', 'users'],
    ]) {
      expect(pageMetadata('/settings', { section: old })).toEqual(pageMetadata('/settings', { section: now }))
    }
    for (const section of [undefined, 'not-a-section', ['mail', 'privacy']]) {
      expect(pageMetadata('/settings', { section }).title).toBe('Profile · Settings')
    }
  })

  it('keeps arbitrary route names, queries, OAuth details and identifiers out of metadata', () => {
    const secret = 'private-person@example.test'
    for (const path of [
      '/mail/folder/' + encodeURIComponent(secret),
      '/mail/keyword/' + encodeURIComponent(secret),
      '/contacts/' + encodeURIComponent(secret),
      '/calendar/' + encodeURIComponent(secret),
      '/login',
      '/oauth/consent',
      '/settings',
    ]) {
      const metadata = pageMetadata(path, {
        q: secret,
        section: secret,
        next: '/mail/42',
        state: secret,
        client_name: secret,
      })
      expect(JSON.stringify(metadata)).not.toContain(secret)
      expect(JSON.stringify(metadata)).not.toContain('/mail/42')
    }
    expect(pageMetadata('/mail/inbox', { q: secret }).title).toBe('Mail search')
    expect(pageMetadata('/mail/inbox', { q: ['one', secret] }).title).toBe('Inbox')
    expect(pageMetadata('/unknown')).toEqual(defaultPageMetadata)
  })

  it('renders correct metadata during server rendering before hydration', async () => {
    const head = createServerHead()
    vi.stubGlobal('useRoute', () => ({ path: '/settings', query: { section: 'privacy' } }))
    const app = createSSRApp(
      defineComponent({
        setup() {
          usePageMetadata()
          return () => h('main')
        },
      }),
    )
    app.use(head)
    await renderToString(app)
    const html = head.render().headTags
    expect(html).toContain('<title>Privacy · Settings</title>')
    expect(html).toContain(`name="robots" content="${privateRobots}"`)
    expect(html).toContain('property="og:title" content="Privacy · Settings"')
    expect(html).toContain('name="twitter:title" content="Privacy · Settings"')
    expect(html).not.toContain('Postroom')
  })

  it('updates and replaces head tags across routes, settings queries and browser history', async () => {
    const head = createClientHead()
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:pathMatch(.*)*', component: defineComponent({ render: () => h('main') }) }],
    })
    await router.push('/mail/inbox')
    await router.isReady()
    wrapper = mount(App, {
      global: { plugins: [router, head], stubs: { UApp: { template: '<slot />' }, NuxtPage: true } },
    })
    for (const [path, title] of [
      ['/mail/inbox', 'Inbox'],
      ['/calendar', 'Calendar'],
      ['/contacts/42', 'Contact'],
      ['/settings/mail', 'Accounts · Settings'],
      ['/settings/users', 'Users · Settings'],
      ['/settings/privacy', 'Privacy · Settings'],
      ['/connect', 'MCP'],
      ['/activity', 'Activity'],
      ['/login?next=/mail/42', 'Sign in'],
    ]) {
      await router.push(path!)
      await flushPromises()
      await renderDOMHead(head)
      expect(document.title).toBe(title)
      expect(document.head.querySelectorAll('title')).toHaveLength(1)
      expect(document.head.querySelectorAll('meta[name="description"]')).toHaveLength(1)
      expect(document.head.querySelector('meta[property="og:title"]')?.getAttribute('content')).toBe(title)
      expect(document.head.querySelector('meta[name="robots"]')?.getAttribute('content')).toBe(privateRobots)
    }
    router.back()
    await flushPromises()
    await renderDOMHead(head)
    expect(document.title).toBe('Activity')
  })

  it('keeps no-index headers on public and rejected private responses, with a deny-all robots file', async () => {
    const login = requestEvent(new Request('http://localhost:3010/login'))
    await security(login)
    expect(responseHeader(login, 'X-Robots-Tag')).toBe(privateRobots)
    const privatePage = requestEvent(new Request('http://localhost:3010/api/mail'))
    await expect(security(privatePage)).rejects.toThrow('Sign in required')
    expect(responseHeader(privatePage, 'X-Robots-Tag')).toBe(privateRobots)
    expect(readFileSync('public/robots.txt', 'utf8')).toBe('User-agent: *\nDisallow: /\n')
  })
})
