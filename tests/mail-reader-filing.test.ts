import { describe, expect, it } from 'vitest'
import { nextMailAfterFiling } from '../app/utils/mail-reader'

// The list as shown, newest first: 1 is the top message.
const shown = [1, 2, 3, 4, 5]

describe('the message that opens after filing the open one', () => {
  it('opens the message above the filed one', () => {
    expect(nextMailAfterFiling({ id: 3, messageIds: shown }, [1, 2, 4, 5], new Set([3]))).toBe(2)
    expect(nextMailAfterFiling({ id: 5, messageIds: shown }, [1, 2, 3, 4], new Set([5]))).toBe(4)
  })

  it('closes the reader after the top message', () => {
    expect(nextMailAfterFiling({ id: 1, messageIds: shown }, [2, 3, 4, 5], new Set([1]))).toBeUndefined()
  })

  it('skips messages above that were filed too or are gone from the list', () => {
    expect(nextMailAfterFiling({ id: 4, messageIds: shown }, [1, 5], new Set([3, 4]))).toBe(1)
    expect(nextMailAfterFiling({ id: 3, messageIds: shown }, [4, 5], new Set([3]))).toBeUndefined()
  })

  it('closes the reader when the filed message was not in the list', () => {
    expect(nextMailAfterFiling({ id: 9, messageIds: shown }, shown, new Set([9]))).toBeUndefined()
  })
})
