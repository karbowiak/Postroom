export type ConnectionSecurity = 'tls' | 'starttls'
export type MailServer = { host: string; port: number; security?: ConnectionSecurity }
export type DavConnection = { url: string; user: string; password: string }
export type GroupwareConnection =
  | { provider: 'nextcloud'; nextcloud: DavConnection }
  | { provider: 'generic'; caldav: DavConnection | null; carddav: DavConnection | null }
export type SmtpConnection = MailServer & { user: string; password: string; useMailCredentials: boolean }
