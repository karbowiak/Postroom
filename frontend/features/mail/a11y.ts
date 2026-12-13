// What a screen reader hears about a mail row beyond its name ("Sender, Subject"): its state, time,
// tags and account, in the order the row shows them. The classic rows and the cards share it.

export interface MailRowFacts {
  unread: boolean
  starred?: boolean
  attachments?: boolean
  /** The time or day as the row shows it ("11:42", "Yesterday"). */
  when?: string
  tags?: readonly string[]
  /** The account, where the list mixes several. */
  account?: string
}

/** "Unread · Flagged · 11:42 · Work, Travel": the row's accessibility description. */
export function mailRowDescription(facts: MailRowFacts) {
  return [
    facts.unread ? 'Unread' : '',
    facts.starred ? 'Flagged' : '',
    facts.attachments ? 'Has attachments' : '',
    facts.when ?? '',
    facts.tags?.length ? facts.tags.join(', ') : '',
    facts.account ? `Account ${facts.account}` : '',
  ].filter(Boolean).join(' · ')
}
