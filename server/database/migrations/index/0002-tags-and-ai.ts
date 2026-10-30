import type { Migration } from '../../migrator'
export default {
  id: '0002_tags_and_ai',
  steps: [
    {
      sql: `
    CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mail_tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      color TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', bundle INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS mail_annotations (
      identity TEXT NOT NULL, tag_id INTEGER NOT NULL REFERENCES mail_tags(id) ON DELETE CASCADE,
      source TEXT NOT NULL CHECK(source IN ('manual','ai')),
      state TEXT NOT NULL CHECK(state IN ('accepted','suggested','rejected')),
      model TEXT, score REAL, reason TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY(identity,tag_id)
    );
    CREATE INDEX IF NOT EXISTS annotations_tag ON mail_annotations(tag_id,state,identity);
    CREATE TABLE IF NOT EXISTS annotation_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, identity TEXT NOT NULL, tag_id INTEGER,
      tag_name TEXT NOT NULL, source TEXT NOT NULL, state TEXT NOT NULL,
      model TEXT, score REAL, reason TEXT, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS annotation_history ON annotation_events(identity,id DESC);
    CREATE INDEX IF NOT EXISTS messages_identity ON messages((coalesce(message_id,'') || char(10) || content_hash));
    CREATE TABLE IF NOT EXISTS classification_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, identity TEXT NOT NULL, revision TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','running','retry','failed','done','cancelled')),
      attempts INTEGER NOT NULL DEFAULT 0, available_at INTEGER NOT NULL,
      lease_until INTEGER, lease_token TEXT, error TEXT, created_at INTEGER NOT NULL, completed_at INTEGER,
      UNIQUE(identity,revision)
    );
    CREATE INDEX IF NOT EXISTS classification_ready ON classification_jobs(state,available_at);
    INSERT INTO mail_tags(name,color,description) SELECT 'Purchases','emerald','Order confirmations, receipts, deliveries and returns. Excludes marketing offers.' WHERE NOT EXISTS(SELECT 1 FROM app_settings WHERE key='tagging.seeded') ON CONFLICT(name) DO NOTHING;
    INSERT INTO mail_tags(name,color,description) SELECT 'Finance','amber','Banking, bills, tax, insurance and financial account information.' WHERE NOT EXISTS(SELECT 1 FROM app_settings WHERE key='tagging.seeded') ON CONFLICT(name) DO NOTHING;
    INSERT INTO mail_tags(name,color,description) SELECT 'Travel','sky','Bookings, tickets, itineraries and accommodation for actual trips.' WHERE NOT EXISTS(SELECT 1 FROM app_settings WHERE key='tagging.seeded') ON CONFLICT(name) DO NOTHING;
    INSERT INTO mail_tags(name,color,description) SELECT 'Newsletters','violet','Mailing lists, promotional campaigns, sales offers and recurring publications.' WHERE NOT EXISTS(SELECT 1 FROM app_settings WHERE key='tagging.seeded') ON CONFLICT(name) DO NOTHING;
    INSERT INTO mail_tags(name,color,description) SELECT 'Personal','rose','Direct personal conversations with friends and family.' WHERE NOT EXISTS(SELECT 1 FROM app_settings WHERE key='tagging.seeded') ON CONFLICT(name) DO NOTHING;
    INSERT INTO mail_tags(name,color,description) SELECT 'Work','blue','Direct professional correspondence, projects and work administration.' WHERE NOT EXISTS(SELECT 1 FROM app_settings WHERE key='tagging.seeded') ON CONFLICT(name) DO NOTHING;
    INSERT OR IGNORE INTO app_settings VALUES('tagging.seeded','true',unixepoch()*1000);
    INSERT OR IGNORE INTO app_settings VALUES('ai.classification','{"enabled":true,"engine":"decision","baseUrl":"http://127.0.0.1:11434","model":"postroom-d3:4k","autoApply":false,"threshold":0.9,"maxCharacters":6000}',unixepoch()*1000);
    INSERT OR IGNORE INTO app_settings VALUES('ai.embeddings','{"enabled":true,"baseUrl":"http://127.0.0.1:11434","model":"postroom-embedding:4k","dimensions":1024,"batchSize":16,"queryPrefix":"Instruct: Given a search query, retrieve relevant emails.\\nQuery: ","passagePrefix":""}',unixepoch()*1000);
  `,
    },
  ],
} satisfies Migration
