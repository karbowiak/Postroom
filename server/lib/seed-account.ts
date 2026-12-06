import { mailTagKeyword } from '../../shared/mail-keywords'
import { tagPresetDefaults } from '../../shared/tag-library'
import { accountDatabase } from './postgres'
const tags = [
  [
    'Purchases',
    'emerald',
    'Order confirmations, receipts, deliveries and returns. Excludes marketing offers.',
  ],
  ['Finance', 'amber', 'Banking, bills, tax, insurance and financial account information.'],
  ['Travel', 'sky', 'Bookings, tickets, itineraries and accommodation for actual trips.'],
  ['Newsletters', 'violet', 'Mailing lists, promotional campaigns, sales offers and recurring publications.'],
  ['Personal', 'rose', 'Direct personal conversations with friends and family.'],
  ['Work', 'blue', 'Direct professional correspondence, projects and work administration.'],
] as const
export async function seedAccount() {
  const settings = [
    ['tagging.seeded', 'true'],
    [
      'ai.classification',
      JSON.stringify({
        enabled: true,
        engine: 'decision',
        baseUrl: 'http://127.0.0.1:11434',
        model: 'postroom-d3:4k',
        autoApply: false,
        threshold: 0.9,
        maxCharacters: 6000,
      }),
    ],
    [
      'ai.embeddings',
      JSON.stringify({
        enabled: true,
        baseUrl: 'http://127.0.0.1:11434',
        model: 'postroom-embedding:4k',
        dimensions: 1024,
        batchSize: 16,
        queryPrefix: 'Instruct: Given a search query, retrieve relevant emails.\nQuery: ',
        passagePrefix: '',
      }),
    ],
  ]
  for (const [name, color, description] of tags) {
    const defaults = tagPresetDefaults(name)!
    const row = await accountDatabase
      .prepare(
        'INSERT INTO mail_tags(name,color,description,bundle,priority) VALUES(?,?,?,?,?) ON CONFLICT(account_id,name) DO NOTHING RETURNING id',
      )
      .get<{ id: number }>(name, color, description, Number(defaults.bundle), defaults.priority)
    if (row) {
      await accountDatabase
        .prepare('UPDATE mail_tags SET imap_keyword=? WHERE id=?')
        .run(mailTagKeyword({ id: row.id, name }), row.id)
    }
  }
  for (const [key, value] of settings) {
    await accountDatabase
      .prepare(
        'INSERT INTO app_settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(account_id,key) DO NOTHING',
      )
      .run(key, value, Date.now())
  }
}
