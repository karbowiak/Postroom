import { describe, expect, it } from 'vitest'
import { mailActionFeedback } from '../app/utils/mail-action-feedback'
import type { MailActionChange } from '../shared/mail'

function change(id: number, folder: string): MailActionChange {
  return { id, before: { folder: 'INBOX', flags: [] }, after: { folder, flags: [] } }
}

describe('Mail action feedback', () => {
  it('counts a move between accounts even when both folders are called INBOX', () => {
    const feedback = mailActionFeedback('move', {
      changes: [
        {
          id: 1,
          before: { folder: 'INBOX', flags: [], mailAccountId: 1 },
          after: { folder: 'INBOX', flags: [], mailAccountId: 2 },
        },
      ],
    })
    expect(feedback.canUndo).toBe(true)
    expect(feedback.title).toBe('Moved to Inbox')
  })
  it('identifies a trashed message and its actual destination, with a reversed Undo description', () => {
    const feedback = mailActionFeedback(
      'trash',
      { changes: [change(1, 'Deleted Items')] },
      'Halloween costumes',
    )
    expect(feedback.title).toBe('Moved to Deleted')
    expect(feedback.description).toBe('Halloween costumes · Inbox → Deleted Items')
    expect(feedback.undoDescription).toBe('Halloween costumes · Deleted Items → Inbox')
    expect(feedback.canUndo).toBe(true)
  })

  it('counts actual changes without counting acknowledged no-ops', () => {
    const feedback = mailActionFeedback('move', {
      changes: [change(1, 'Archive/2026'), change(2, 'Archive/2026'), change(3, 'INBOX')],
    })
    expect(feedback.title).toBe('2 messages moved to Archive/2026')
    expect(feedback.description).toBe('Inbox → Archive/2026')
  })

  it('offers no Undo when flags are merely returned in a different order', () => {
    const feedback = mailActionFeedback('flag', {
      changes: [
        {
          id: 1,
          before: { folder: 'INBOX', flags: ['\\Seen', '\\Flagged'] },
          after: { folder: 'INBOX', flags: ['\\Flagged', '\\Seen'] },
        },
      ],
    })
    expect(feedback.title).toBe('Already flagged')
    expect(feedback.canUndo).toBe(false)
  })
})
