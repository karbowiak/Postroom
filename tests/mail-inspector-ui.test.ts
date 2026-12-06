// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { computed, defineComponent, h, ref, watch } from 'vue'
import MailInspector from '../app/components/MailInspector.vue'
import type { SenderVerdict } from '../app/types/api'

const Modal = defineComponent({
  setup(_, { slots }) {
    return () => h('div', [slots.title?.(), slots.body?.()])
  },
})
let wrapper: VueWrapper | undefined
// The sender's own forged header sits below the receiving server's report.
const headers = [
  'Authentication-Results: mx.receiver.test; dmarc=fail header.from=shop.example',
  'Authentication-Results: mx.google.com; spf=pass; dkim=pass header.d=shop.example; dmarc=pass',
  'From: news@shop.example',
].join('\r\n')
async function inspect(senderVerdict: SenderVerdict) {
  for (const [key, value] of Object.entries({ ref, computed, watch })) vi.stubGlobal(key, value)
  vi.stubGlobal(
    '$fetch',
    vi
      .fn()
      .mockResolvedValue({ headers, html: '', sanitizedHtml: '', text: '', attachments: [], senderVerdict }),
  )
  wrapper = mount(MailInspector, {
    props: { messageId: 7, open: true },
    global: { stubs: { PostroomModal: Modal, UIcon: true, UButton: true, UAlert: true, USkeleton: true } },
  })
  await flushPromises()
  return {
    reporter: wrapper.get('.mail-inspect-reporter').text(),
    verdicts: wrapper.findAll('.mail-verdict').map(item => [item.classes().at(-1), item.text()]),
  }
}
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  vi.unstubAllGlobals()
})

describe('Inspector authentication verdict', () => {
  it("shows the server's verdict from the receiving server, not a forged pass lower in the headers", async () => {
    const shown = await inspect({
      reporter: 'mx.receiver.test',
      results: [{ method: 'dmarc', result: 'fail', domain: 'shop.example', aligned: true }],
      verified: false,
    })
    expect(shown.reporter).toContain('Reported by mx.receiver.test, the receiving server.')
    expect(shown.reporter).toContain('not verified')
    expect(shown.verdicts).toEqual([
      ['neutral', 'SPFnone'],
      ['neutral', 'DKIMnone'],
      ['fail', 'DMARCfailshop.example'],
    ])
    // The raw headers, including the forged one, still show as text.
    expect(wrapper!.get('.mail-header-table').text()).toContain('mx.google.com')
  })
  it('marks a pass for another domain as neutral and an aligned pass as verified', async () => {
    const shown = await inspect({
      reporter: 'mx.receiver.test',
      results: [
        { method: 'spf', result: 'pass', domain: 'bounces.mailer.example', aligned: false },
        { method: 'dkim', result: 'pass', domain: 'mailer.example', aligned: false },
        { method: 'dkim', result: 'pass', domain: 'shop.example', aligned: true },
        { method: 'dmarc', result: 'pass', domain: null, aligned: true },
      ],
      verified: true,
    })
    expect(shown.reporter).toContain('The sender is verified')
    expect(shown.verdicts).toEqual([
      ['neutral', 'SPFpassbounces.mailer.example, not the From domain'],
      ['pass', 'DKIMpassshop.example'],
      ['pass', 'DMARCpass'],
    ])
  })
  it('says when the receiving server added no report', async () => {
    const shown = await inspect({ reporter: null, results: [], verified: false })
    expect(shown.reporter).toContain('The receiving server added no authentication report.')
    expect(shown.verdicts.map(([tone]) => tone)).toEqual(['neutral', 'neutral', 'neutral'])
  })
})
