import { describe, expect, it } from 'vitest'
import {
  mailSender,
  mailParty,
  mailSendingTitle,
  mailRecipientNames,
  mailPreview,
  mailListDate,
  mailHeaderDate,
  mailBodySegments,
  previewKeywords,
} from '../app/utils/mail-presentation'

describe('Mail presentation', () => {
  it('names the recipients of sent mail and the sender of other mail', () => {
    expect(mailRecipientNames('"Nielsen, Louis" <louis@example.test>, ann@example.test')).toEqual([
      'Nielsen, Louis',
      'ann@example.test',
    ])
    const row = {
      sender: 'Me <me@example.test>',
      recipients: 'Adam <adam@example.test>, Ann <ann@example.test>',
    }
    expect(mailParty(row)).toBe('Me')
    expect(mailParty(row, true)).toBe('To: Adam, Ann')
    expect(mailParty({ sender: 'Me <me@example.test>', recipients: '' }, true)).toBe('No recipients')
    expect(mailSendingTitle('Adam <adam@example.test>')).toBe('Sending to Adam')
    expect(mailSendingTitle('Adam <adam@example.test>, ann@example.test')).toBe(
      'Sending to Adam and ann@example.test',
    )
    expect(mailSendingTitle('a@example.test, b@example.test, c@example.test')).toBe(
      'Sending to a@example.test and 2 more',
    )
    expect(mailSendingTitle('')).toBe('Sending your message')
  })

  it('keeps display names, address fallbacks and quoted commas readable', () => {
    expect(mailSender('"Nielsen, Louis" <louis@example.test>')).toEqual({
      name: 'Nielsen, Louis',
      email: 'louis@example.test',
    })
    expect(mailSender('<hello@example.test>').name).toBe('hello@example.test')
    expect(mailSender('')).toEqual({ name: 'Unknown sender', email: '' })
  })
  it('cleans display previews without losing link labels or Danish characters', () => {
    expect(
      mailPreview(
        '**Kære Michael** &amp; Søren\u2800\u200c\n [Se din ordre](https://example.test/order?tracking=123) ![pixel](https://example.test/pixel)',
      ),
    ).toBe('Kære Michael & Søren Se din ordre')
    expect(mailPreview('[https://example.test/pixel] &#x200c;&#160; Dit løntjek')).toBe('Dit løntjek')
    expect(mailPreview('Gode råd ? ? ? ? ? ? ? ? ? ? ')).toBe('Gode råd')
    expect(mailPreview('[Read the update](https://example.test/truncated')).toBe('Read the update')
  })
  it('uses compact Copenhagen dates with calendar-day boundaries across DST', () => {
    const now = Date.parse('2026-10-30T22:00:00Z')
    expect(mailListDate('2026-10-30T19:35:00Z', now)).toBe('20:35')
    expect(mailListDate('2026-10-29T12:00:00Z', now)).toBe('Yesterday')
    expect(mailListDate('2026-10-27T12:00:00Z', now)).toBe('Tue')
    expect(mailListDate('2026-10-01T12:00:00Z', now)).toBe('1 Oct')
    expect(mailListDate('2025-12-18T12:00:00Z', now)).toBe('18 Dec 2025')
    expect(mailListDate('2026-10-24T22:30:00Z', Date.parse('2026-10-25T23:30:00Z'))).toBe('Yesterday')
    expect(mailHeaderDate('2026-10-30T19:35:00Z')).toBe('30 Oct 2026 at 20:35')
    expect(mailListDate('invalid', now)).toBe('Unknown date')
  })
  it('leaves credentials-bearing links as text and preserves code indentation', () => {
    const source =
      '  const value = 1;\n\nhttps://person:password@example.test/path\nhttps://example.test/hello.'
    const segments = mailBodySegments(source)
    expect(segments.filter(segment => segment.type === 'link')).toEqual([
      { type: 'link', text: 'https://example.test/hello', href: 'https://example.test/hello', image: false },
    ])
    expect(segments[0]).toMatchObject({ type: 'text', text: expect.stringContaining('  const value = 1;') })
    expect(segments[0]).toMatchObject({ text: expect.stringContaining('person:password') })
    expect(mailBodySegments('Hello' + ' \u200c'.repeat(100) + '\r\n\r\n \r\n\r\n  Code')).toEqual([
      { type: 'text', text: 'Hello\n\n  Code' },
    ])
  })

  it('finds mailto links in the text version of a message', () => {
    expect(mailBodySegments('Write to mailto:room@example.test?subject=Hello.')).toEqual([
      { type: 'text', text: 'Write to ' },
      {
        type: 'link',
        text: 'mailto:room@example.test?subject=Hello',
        href: 'mailto:room@example.test?subject=Hello',
        image: false,
      },
      { type: 'text', text: '.' },
    ])
  })

  it('names only keywords people set in the preview line', () => {
    expect(previewKeywords(['$hasnoattachment', '$NotJunk', 'Invoices', '$Forwarded', 'urgent'])).toEqual([
      'Invoices',
      'urgent',
    ])
    expect(previewKeywords(['$Junk'])).toEqual([])
    expect(previewKeywords(['NotJunk', 'Junk', 'NonJunk', 'Invoices'])).toEqual(['Invoices'])
  })
})
