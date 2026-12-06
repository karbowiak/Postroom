export const nativePushMigration = {
  id: '0020_native_push',
  sql: /*sql*/ `
 ALTER TABLE auth.push_subscriptions ADD COLUMN transport text NOT NULL DEFAULT 'web'
   CHECK (transport IN ('web', 'unifiedpush', 'fcm'));
 `,
} as const
