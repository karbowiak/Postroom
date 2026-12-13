// Named contract types the UI uses. They come from the generated schema, so a contract change
// shows up as a type error where the UI depends on it.
import type { Schemas } from './client'

export type { Schemas }

export type MailAttachment = Schemas['MailAttachment']
export type MailSummary = Schemas['MessageSummary']
export type MailMessage = Schemas['MessageDetail']
export type Placement = Schemas['Placement']
export type MailPage = Schemas['MessagePage']
export type MailTag = Schemas['MailTag']
export type TagColor = Schemas['TagColor']
export type TagDefinition = Schemas['TagDefinition']
export type FolderSummary = Schemas['FolderSummary']
export type MailAccount = Schemas['AccountView']
export type MailActionKind = Schemas['MailActionKind']
export type UserStatus = Schemas['UserStatus']
export type SessionUser = Schemas['SessionUser']
