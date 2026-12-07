import type { session } from '../../server/lib/browser-sessions'
/** Infer wire contracts from their producers; these imports are erased from the browser bundle. */
export type AuthSession = { user: Awaited<ReturnType<typeof session>> }
export type { MailMessage, MailSearchResult } from '../../server/lib/search'
export type MailOpenPgpEvidence = Awaited<
  ReturnType<typeof import('../../server/lib/mail-openpgp/service').inspectMailSignatures>
>
export type MailOpenPgpKeyList = Awaited<
  ReturnType<typeof import('../../server/lib/mail-openpgp/store').listPublicKeys>
>
export type MailDraft = Awaited<ReturnType<typeof import('../../server/lib/mail-compose').getDraft>>
export type { SenderVerdict } from '../../server/lib/mail-render/authentication'
export type CalendarSummary = Awaited<
  ReturnType<typeof import('../../server/api/calendar/calendars.get').default>
>['calendars'][number]
export type AddressBook = Awaited<
  ReturnType<typeof import('../../server/api/contacts/address-books.get').default>
>['addressBooks'][number]
export type AccountProfile = Awaited<ReturnType<typeof import('../../server/lib/users').accountProfile>>
export type NotificationDevice = Awaited<
  ReturnType<typeof import('../../server/lib/push-subscriptions').notificationDevices>
>[number]
export type WorkspaceStatus = Awaited<ReturnType<typeof import('../../server/lib/status').status>>
export type MailFilePage = Awaited<ReturnType<typeof import('../../server/lib/mail-files').listMailFiles>>
export type MailFile = MailFilePage['files'][number]
export type GroupedMailPage = Awaited<
  ReturnType<typeof import('../../server/lib/mail-grouped').listGroupedMail>
>
export type { GroupedMailMessage } from '../../server/lib/mail-grouped'
export type BundleMemberPage = Awaited<
  ReturnType<typeof import('../../server/lib/mail-grouped').listBundleMembers>
>
export type InboxViewPreference = Awaited<
  ReturnType<typeof import('../../server/lib/mail-inbox-view').getInboxView>
>
export type MailTriageStatus = Awaited<ReturnType<typeof import('../../server/lib/mail-triage').triageStatus>>
export type OAuthGrant = Awaited<
  ReturnType<typeof import('../../server/lib/oauth-grants').listOAuthGrants>
>[number]
export type AuditEntry = Awaited<ReturnType<typeof import('../../server/lib/audit').listAudit>>[number]
