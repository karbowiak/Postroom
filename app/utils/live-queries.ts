const groupware = [
  'groupware-preferences',
  'calendar-month',
  'calendar-upcoming',
  'calendar-list',
  'contacts-directory',
  'contacts-books',
  'contacts-card',
]
const mail = [
  'tags',
  'mail-bundles',
  'mail-queue',
  'mail-queue-item',
  'mail-actions',
  'mail-drafts',
  'mail-files',
  'work-items',
]
const settings = [
  ...groupware,
  'tags',
  'mail-bundles',
  'appearance',
  'ai-settings',
  'ai-connection',
  'ai-models',
  'embedding-settings',
  'mail-preferences',
  'mail-rendering',
  'connected-accounts',
  'sender-memory',
]
const affected: Record<string, string[]> = {
  mail,
  tags: ['tags', 'mail-bundles', 'sender-memory', 'work-items'],
  classification: ['tags', 'mail-bundles', 'work-items'],
  embeddings: ['work-items'],
  dav: groupware,
  settings,
  'ai-usage': ['ai-usage'],
  queue: ['queue', 'work-items'],
  resync: [...new Set(['status', ...settings, ...mail, 'system-info', 'ai-usage', 'queue'])],
}
export function affectedLiveQueries(topics: Set<string>) {
  return new Set([...topics].flatMap(topic => affected[topic] || []))
}
