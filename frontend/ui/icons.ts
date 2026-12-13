// Shared Lucide icons (assets/icons/LICENSE-LUCIDE) and the Postroom mark.
import type { ImageAsset } from 'nsh/types'
import type { MailboxIconName } from '../data/mailboxes'
import type { WorkspaceView } from '../data/routes'
import mark from '../assets/postroom.svg'
import activity from '../assets/icons/activity.svg'
import archive from '../assets/icons/archive.svg'
import arrowLeft from '../assets/icons/arrow-left.svg'
import arrowRight from '../assets/icons/arrow-right.svg'
import calendar from '../assets/icons/calendar.svg'
import calendarDays from '../assets/icons/calendar-days.svg'
import check from '../assets/icons/check.svg'
import chevronDown from '../assets/icons/chevron-down.svg'
import chevronLeft from '../assets/icons/chevron-left.svg'
import chevronRight from '../assets/icons/chevron-right.svg'
import chevronUp from '../assets/icons/chevron-up.svg'
import circleAlert from '../assets/icons/circle-alert.svg'
import clock from '../assets/icons/clock.svg'
import codeXml from '../assets/icons/code-xml.svg'
import contactRound from '../assets/icons/contact-round.svg'
import copy from '../assets/icons/copy.svg'
import ellipsis from '../assets/icons/ellipsis.svg'
import fileArchive from '../assets/icons/file-archive.svg'
import filePen from '../assets/icons/file-pen.svg'
import fileSpreadsheet from '../assets/icons/file-spreadsheet.svg'
import fileText from '../assets/icons/file-text.svg'
import file from '../assets/icons/file.svg'
import flagOff from '../assets/icons/flag-off.svg'
import flag from '../assets/icons/flag.svg'
import folderInput from '../assets/icons/folder-input.svg'
import folder from '../assets/icons/folder.svg'
import forward from '../assets/icons/forward.svg'
import image from '../assets/icons/image.svg'
import inbox from '../assets/icons/inbox.svg'
import info from '../assets/icons/info.svg'
import list from '../assets/icons/list.svg'
import loaderCircle from '../assets/icons/loader-circle.svg'
import lock from '../assets/icons/lock.svg'
import logOut from '../assets/icons/log-out.svg'
import mailOpen from '../assets/icons/mail-open.svg'
import mailPlus from '../assets/icons/mail-plus.svg'
import mail from '../assets/icons/mail.svg'
import mails from '../assets/icons/mails.svg'
import mapPin from '../assets/icons/map-pin.svg'
import moon from '../assets/icons/moon.svg'
import paperclip from '../assets/icons/paperclip.svg'
import pencil from '../assets/icons/pencil.svg'
import plug from '../assets/icons/plug.svg'
import plus from '../assets/icons/plus.svg'
import refreshCw from '../assets/icons/refresh-cw.svg'
import replyAll from '../assets/icons/reply-all.svg'
import reply from '../assets/icons/reply.svg'
import searchX from '../assets/icons/search-x.svg'
import search from '../assets/icons/search.svg'
import sendHorizontal from '../assets/icons/send-horizontal.svg'
import send from '../assets/icons/send.svg'
import settings from '../assets/icons/settings-2.svg'
import shieldAlert from '../assets/icons/shield-alert.svg'
import shieldCheck from '../assets/icons/shield-check.svg'
import sparkles from '../assets/icons/sparkles.svg'
import squareCheck from '../assets/icons/square-check.svg'
import star from '../assets/icons/star.svg'
import sun from '../assets/icons/sun.svg'
import tag from '../assets/icons/tag.svg'
import trash2 from '../assets/icons/trash-2.svg'
import users from '../assets/icons/users.svg'
import x from '../assets/icons/x.svg'

export const icon = {
  mark, mail, search, back: arrowLeft, clip: paperclip, sparkles, star, up: chevronUp, down: chevronDown, close: x,
  activity, archive, arrowRight, calendar, calendarDays, check, chevronLeft, chevronRight,
  alert: circleAlert, clock, codeXml, contactRound, copy, ellipsis, fileArchive, filePen,
  fileSpreadsheet, fileText, file, flag, unflag: flagOff, move: folderInput, folder, forward,
  image, inbox, info, list, loader: loaderCircle, lock, logOut, mailOpen, mailPlus, mails,
  mapPin, moon, pencil, plug, plus, refresh: refreshCw, reply, replyAll, searchX, send,
  junk: shieldAlert, notJunk: shieldCheck, squareCheck, sun, tag, trash: trash2, users,
}

export const viewIcon: Record<WorkspaceView, ImageAsset> = {
  mail, calendar: calendarDays, contacts: contactRound, mcp: plug, activity, settings,
}

export const mailboxIcon: Record<MailboxIconName, ImageAsset> = {
  inbox, all: mails, drafts: filePen, outbox: sendHorizontal, files: paperclip, sent: send, junk: shieldAlert, trash: trash2, archive, folder,
}

/** Mailbox icon hues, as the reference colors its sidebar. */
export const mailboxTone: Record<MailboxIconName, string> = {
  inbox: 'c-green', all: 'c-blue', drafts: 'c-orange', outbox: 'c-blue', files: 'c-cyan', sent: 'c-blue', junk: 'c-red', trash: 'c-red', archive: 'c-purple', folder: 'muted-foreground',
}
