// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { ref, computed, watch } from 'vue'
import MailSidebar from '../app/components/MailSidebar.vue'
import FolderTree from '../app/components/FolderTree.vue'
afterEach(() => vi.unstubAllGlobals())
describe('Standard mailbox navigation', () => {
  it('groups standard folders, keeps Archive children, and opens All mail', async () => {
    vi.stubGlobal('ref', ref)
    vi.stubGlobal('computed', computed)
    vi.stubGlobal('watch', watch)
    const wrapper = mount(MailSidebar, {
      props: {
        boxes: [
          { path: 'INBOX', name: 'INBOX', indexed: 2, unread: 1 },
          { path: 'Sent', name: 'Sent', indexed: 1 },
          { path: 'Sent Items', name: 'Sent Items', special_use: '\\Sent', indexed: 3 },
          { path: 'Archive', name: 'Archive', special_use: '\\Archive', indexed: 2 },
          { path: 'Archive/Receipts', name: 'Receipts', indexed: 1 },
        ],
        total: 9,
        folder: 'INBOX',
      },
      global: { components: { FolderTree }, stubs: { UIcon: true } },
    })
    const all = wrapper.findAll('button').find(button => button.text().startsWith('All mail'))!
    const inbox = wrapper.findAll('button').find(button => button.text().startsWith('Inbox'))!
    expect(inbox.attributes('aria-current')).toBe('page')
    await all.trigger('click')
    expect(wrapper.emitted('folder')).toEqual([['']])
    expect(wrapper.findAll('button').filter(button => button.text().startsWith('Sent'))).toHaveLength(1)
    await wrapper
      .findAll('button')
      .find(button => button.text().startsWith('Drafts'))!
      .trigger('click')
    expect(wrapper.emitted('queue')).toEqual([['drafts']])
    await wrapper
      .findAll('button')
      .find(button => button.text().startsWith('Sent'))!
      .trigger('click')
    expect(wrapper.emitted('collection')).toEqual([['sent', undefined]])
    await wrapper.get('[aria-label="Expand Archive"]').trigger('click')
    expect(wrapper.text()).toContain('Receipts')
    wrapper.unmount()
  })
  it('shows unified mailboxes, then a section per account that opens its own folders', async () => {
    vi.stubGlobal('ref', ref)
    vi.stubGlobal('computed', computed)
    vi.stubGlobal('watch', watch)
    const groups = (archive: string) => [
      { role: 'archive' as const, label: 'Archive', path: archive, paths: [archive], count: 1, unread: 0 },
    ]
    const wrapper = mount(MailSidebar, {
      props: {
        boxes: [
          { mail_account_id: 1, path: 'INBOX', name: 'INBOX', indexed: 2, unread: 2 },
          { mail_account_id: 1, path: 'Archive', name: 'Archive', indexed: 1 },
          { mail_account_id: 2, path: 'INBOX', name: 'INBOX', indexed: 3, unread: 1 },
          { mail_account_id: 2, path: 'Saved', name: 'Saved', indexed: 1 },
          { mail_account_id: 2, path: 'Projects', name: 'Projects', indexed: 4 },
        ],
        groups: [
          {
            role: 'archive',
            label: 'Archive',
            path: 'Archive',
            paths: ['Archive', 'Saved'],
            count: 2,
            unread: 0,
          },
        ],
        accounts: [
          { id: 1, label: 'Home', collections: groups('Archive') },
          { id: 2, label: 'Work', collections: groups('Saved') },
        ],
        total: 9,
        folder: 'INBOX',
        mailAccount: 2,
      },
      global: { components: { FolderTree }, stubs: { UIcon: true, UButton: true } },
    })
    const unified = wrapper.get('[data-mailbox-inbox]')
    expect(unified.text()).toContain('3')
    expect(unified.attributes('aria-current')).toBeUndefined()
    const work = wrapper.get('section[aria-label="Work"]')
    expect(work.text()).toContain('Work')
    expect(work.text()).toContain('Projects')
    expect(wrapper.get('section[aria-label="Home"]').text()).not.toContain('Projects')
    // Only Work's own Inbox is open.
    expect(work.find('[aria-current="page"]').text()).toContain('Inbox')
    expect(wrapper.get('section[aria-label="Home"]').find('[aria-current="page"]').exists()).toBe(false)
    await work
      .findAll('button')
      .find(button => button.text().startsWith('Projects'))!
      .trigger('click')
    expect(wrapper.emitted('folder')).toEqual([['Projects', 2]])
    await work.get('[data-folder-role="archive"]').trigger('click')
    expect(wrapper.emitted('collection')).toEqual([['archive', 2]])
    await unified.trigger('click')
    expect(wrapper.emitted('folder')!.at(-1)).toEqual(['INBOX'])
    wrapper.unmount()
  })
})
