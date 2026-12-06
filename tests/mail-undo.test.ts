import { describe, expect, it } from 'vitest'
import { mailUndoFailed, type MailActionResult } from '../shared/mail'

const outcome = (state: string): MailActionResult => ({
  id: 'fixture',
  state,
  changes: [],
  failures: [],
  error: null,
  undoneBy: null,
})
describe('Undo feedback', () => {
  it('handles both a replayed undo and a new batch, including partial failure', () => {
    expect(mailUndoFailed(outcome('done'))).toBe(false)
    expect(mailUndoFailed(outcome('uncertain'))).toBe(true)
    expect(mailUndoFailed({ results: [outcome('done'), outcome('failed')] })).toBe(true)
    expect(mailUndoFailed({ results: [outcome('done')] })).toBe(false)
    expect(mailUndoFailed({ results: [] })).toBe(false)
  })
})
