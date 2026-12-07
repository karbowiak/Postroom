export const mailArrivalAnnouncementsMigration = {
  id: '0024_mail_arrival_announcements',
  sql: `
 ALTER TABLE app.mail_arrivals ADD COLUMN announced_at bigint DEFAULT 0;
 ALTER TABLE app.mail_arrivals ALTER COLUMN announced_at DROP DEFAULT;
 CREATE INDEX mail_arrivals_unannounced ON app.mail_arrivals(account_id,created_at)
  WHERE announced_at IS NULL;
 CREATE INDEX mail_arrivals_recent ON app.mail_arrivals(account_id,created_at);
 `,
} as const
