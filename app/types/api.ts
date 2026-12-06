import type { session } from '../../server/lib/browser-sessions'
/** Infer wire contracts from their producers; these imports are erased from the browser bundle. */
export type AuthSession = { user: Awaited<ReturnType<typeof session>> }
export type { MailMessage, MailSearchResult } from '../../server/lib/search'
export type MailDraft = Awaited<ReturnType<typeof import('../../server/lib/mail-compose').getDraft>>
export type { SenderVerdict } from '../../server/lib/mail-render/authentication'
export type CalendarSummary = Awaited<
  ReturnType<typeof import('../../server/api/calendar/calendars.get').default>
>['calendars'][number]
export type AddressBook = Awaited<
  ReturnType<typeof import('../../server/api/contacts/address-books.get').default>
>['addressBooks'][number]
export type AccountProfile = Awaited<ReturnType<typeof import('../../server/lib/users').accountProfile>>
export type WorkspaceStatus = Awaited<ReturnType<typeof import('../../server/lib/status').status>>
export type MailFilePage = Awaited<ReturnType<typeof import('../../server/lib/mail-files').listMailFiles>>
export type MailFile = MailFilePage['files'][number]
