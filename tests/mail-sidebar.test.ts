// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { ref, computed, watch } from 'vue'
import MailSidebar from '../app/components/MailSidebar.vue'
import FolderTree from '../app/components/FolderTree.vue'
afterEach(() => vi.unstubAllGlobals())
describe('Standard mailbox navigation', () => {
  it('groups standard folders, keeps Archive children, and aligns All mail with folder rows', async () => {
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
    expect(all.element.parentElement?.className).toBe(inbox.element.parentElement?.className)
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
    expect(wrapper.emitted('collection')).toEqual([['sent']])
    await wrapper.get('[aria-label="Expand Archive"]').trigger('click')
    expect(wrapper.text()).toContain('Receipts')
    wrapper.unmount()
  })
})
