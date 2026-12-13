// A generated mailbox for scroll and virtualization checks. All content is synthetic.
import type { FixtureMessage } from './mailSeed'
import { createFixtureStore } from './store'

const senders = ['Mara Ellis', 'Theo Park', 'June Lin', 'Folio Supply', 'Northline Rail']

export function largeStore(count: number) {
  const store = createFixtureStore(undefined, { cards: false })
  const tags = store.mail.tags
  store.mail.messages = Array.from({ length: count }, (_, i): FixtureMessage => {
    const name = senders[i % senders.length]!
    const text = 'Generated body for message ' + (i + 1) + '.'
    const tag = tags[i % 4]!
    const sentAt = Math.floor((store.now - i * 1_200_000) / 1000)
    const folder = i % 5 === 4 ? 'Archive' : 'INBOX'
    const folderId = store.mail.folders.find(f => f.accountId === 1 && f.path === folder)?.id ?? 1
    return {
      id: 10_000 + i,
      messageId: null,
      inReplyTo: null,
      fromName: name,
      fromAddress: `${name.toLowerCase().replace(/\s+/g, '.')}@bulk.example`,
      addresses: [{ name: 'Alex Morgan', address: 'alex@fieldnotes.example', role: 'to' }],
      sentAt,
      size: 400,
      bodyCached: true,
      nextOffset: null,
      text,
      textLength: text.length,
      subject: 'Synthetic message ' + (i + 1),
      snippet: 'Generated preview line for message ' + (i + 1) + '.',
      headers: {},
      hasAttachments: false,
      attachments: [],
      tags: [{ ...tag, source: 'manual', state: 'accepted', model: null, score: null, reason: null, updatedAt: 0 }],
      placements: [{
        placementId: 10_000 + i,
        revision: 1,
        accountId: 1,
        folderId,
        folder,
        uid: 10_000 + i,
        uidValidity: 1,
        seen: Boolean(i % 3),
        flagged: i % 17 === 0,
        answered: false,
        deleted: false,
        draft: false,
        junk: false,
        sentAt,
        serverKeywords: [],
      }],
    }
  })
  return store
}
