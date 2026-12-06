// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import AttachmentPreview from '../app/components/AttachmentPreview.vue'
import MailAttachments from '../app/components/MailAttachments.vue'
import { mailFileFilterQuery, parseMailFileFilters } from '../app/composables/useMailFiles'
import { mailFilePreview } from '../shared/mail-files'
import { fileAttachments } from '../shared/mail'
import { parseWorkspacePath, workspacePath } from '../app/utils/workspace-routes'

const stubs = {
  PostroomModal: {
    props: ['open', 'title'],
    template: '<section><slot name="body" /><slot name="footer" /></section>',
  },
  UButton: { props: ['href'], template: '<a :href="href"><slot /></a>' },
  UIcon: true,
  AttachmentPreview: true,
}
const file = (filename: string, contentType: string) => ({
  messageId: 7,
  index: 2,
  filename,
  contentType,
  size: 2048,
})

describe('Attachment preview', () => {
  it('shows a PDF in a frame and an image in an image element, from the preview route', () => {
    const pdf = mount(AttachmentPreview, {
      props: { open: true, file: file('a.pdf', 'application/pdf') },
      global: { stubs },
    })
    expect(pdf.get('iframe').attributes('src')).toBe('/api/mail/7/attachments/2?preview=1')
    // Browsers refuse to run their PDF viewer in a sandboxed frame; the server response sets the frame rules.
    expect(pdf.get('iframe').attributes('sandbox')).toBeUndefined()
    expect(pdf.findAll('a').map(link => link.attributes('href'))).toEqual([
      '/api/mail/7/attachments/2?preview=1',
      '/api/mail/7/attachments/2',
    ])
    const image = mount(AttachmentPreview, {
      props: { open: true, file: file('a.png', 'image/png') },
      global: { stubs },
    })
    expect(image.get('img').attributes('src')).toBe('/api/mail/7/attachments/2?preview=1')
  })

  it('offers only a download for a file it cannot preview', () => {
    const svg = mount(AttachmentPreview, {
      props: { open: true, file: file('logo.svg', 'image/svg+xml') },
      global: { stubs },
    })
    expect(svg.find('iframe').exists()).toBe(false)
    expect(svg.find('img').exists()).toBe(false)
    expect(svg.text()).toContain('This file type cannot be previewed.')
    expect(svg.findAll('a').map(link => link.attributes('href'))).toEqual(['/api/mail/7/attachments/2'])
  })

  it('lets the reader preview PDFs and images and download the rest', () => {
    const wrapper = mount(MailAttachments, {
      props: {
        messageId: 7,
        files: [
          { index: 0, filename: 'report.pdf', contentType: 'application/pdf', size: 10 },
          { index: 1, filename: 'data.zip', contentType: 'application/zip', size: 10 },
        ],
      },
      global: { stubs },
    })
    expect(wrapper.find('[aria-label="Preview report.pdf"]').exists()).toBe(true)
    expect(wrapper.find('[aria-label="Preview data.zip"]').exists()).toBe(false)
    expect(wrapper.find('a[href="/api/mail/7/attachments/1"]').text()).toContain('data.zip')
  })

  it('leaves inline images to the body, with no chip and no list when nothing else remains', () => {
    const logo = { index: 0, filename: 'logo.png', contentType: 'image/png', size: 10, inline: true }
    const mixed = mount(MailAttachments, {
      props: { messageId: 7, files: [logo, { ...logo, index: 1, filename: 'photo.png', inline: false }] },
      global: { stubs },
    })
    expect(mixed.find('[aria-label="Preview logo.png"]').exists()).toBe(false)
    expect(mixed.find('[aria-label="Preview photo.png"]').exists()).toBe(true)
    const only = mount(MailAttachments, { props: { messageId: 7, files: [logo] }, global: { stubs } })
    expect(only.find('ul').exists()).toBe(false)
  })

  it('counts unmarked and non-inline attachments as files', () => {
    expect(fileAttachments([{ inline: true }, { inline: false }, {}])).toEqual([{ inline: false }, {}])
    expect(fileAttachments(undefined)).toEqual([])
  })

  it.each([
    ['application/pdf', 'x', 'pdf'],
    ['image/jpeg', 'x.jpg', 'image'],
    ['image/heic', 'x.heic', null],
    ['image/svg+xml', 'x.svg', null],
    ['text/html', 'x.html', null],
  ] as const)('previews %s as %s', (type, name, expected) => {
    expect(mailFilePreview(type, name)).toBe(expected)
  })
})

describe('Files filters in the address', () => {
  it('gives the files library an address in Mail', () => {
    expect(workspacePath('files')).toBe('/mail/files')
    expect(parseWorkspacePath('/mail/files')).toEqual({ view: 'mail', mail: { kind: 'files' } })
    expect(parseWorkspacePath('/mail/files/1')).toBeNull()
    expect(parseWorkspacePath('/mail/bundle/3/files')).toBeNull()
    // The old address is no longer a view; the auth middleware redirects it.
    expect(parseWorkspacePath('/files')).toBeNull()
  })

  it('round-trips filters and drops defaults and invalid values', () => {
    const filters = parseMailFileFilters({
      q: 'invoice',
      kind: 'pdf',
      folder: 'inbox',
      direction: 'sent',
      account: '3',
      person: 'ada',
      after: '2026-01-01',
      before: 'soon',
      sort: 'largest',
      offset: '75',
    })
    expect(filters).toMatchObject({ kind: 'pdf', account: 3, before: '', sort: 'largest', offset: 50 })
    expect(mailFileFilterQuery(filters)).toEqual({
      q: 'invoice',
      kind: 'pdf',
      folder: 'inbox',
      direction: 'sent',
      account: '3',
      person: 'ada',
      after: '2026-01-01',
      sort: 'largest',
      offset: '50',
    })
    expect(
      mailFileFilterQuery(parseMailFileFilters({ kind: 'junk', folder: 'junk', sort: 'x', account: '-1' })),
    ).toEqual({})
  })
})
