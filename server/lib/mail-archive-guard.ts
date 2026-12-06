import type { CachedMailLocation } from './mail-actions'
import { sameMailFlags } from '../../shared/mail'

export type ArchiveSnapshotMember = {
  id: number
  mailboxId: number
  uid: number
  uidValidity: string
  flags: string[]
  date: string
  identity: string
}

export type ArchiveGuard = {
  mailAccountId: number
  destination: string
  members: ReadonlyMap<number, ArchiveSnapshotMember>
  checkMembership: (member: ArchiveSnapshotMember) => Promise<boolean>
}

export class ArchiveSkipped extends Error {}

export function hasArchiveHttpStatus(error: unknown, ...codes: number[]) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'statusCode' in error &&
    typeof error.statusCode === 'number' &&
    codes.includes(error.statusCode)
  )
}

export function archiveLocationMatches(expected: ArchiveSnapshotMember, row: CachedMailLocation) {
  return (
    row.path.toLowerCase() === 'inbox' &&
    expected.mailboxId === row.mailbox_id &&
    expected.uid === row.uid &&
    expected.uidValidity === row.uid_validity &&
    sameMailFlags(expected.flags, JSON.parse(row.flags))
  )
}
