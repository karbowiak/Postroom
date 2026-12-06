export const desktopNotificationsMigration = {
  id: '0023_desktop_notifications',
  sql: /*sql*/ `
 ALTER TABLE auth.push_subscriptions DROP CONSTRAINT push_subscriptions_transport_check;
 ALTER TABLE auth.push_subscriptions ADD CONSTRAINT push_subscriptions_transport_check
   CHECK (transport IN ('web', 'unifiedpush', 'fcm', 'desktop'));
 `,
} as const
