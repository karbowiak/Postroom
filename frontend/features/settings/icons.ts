// Lucide icons the settings view uses, keyed by their Lucide names (the reference's i-lucide-<name>).
import type { ImageAsset } from 'nsh/types'
import { icon } from '../../ui/icons'
import arrowDown from '../../assets/icons/arrow-down.svg'
import arrowRightLeft from '../../assets/icons/arrow-right-left.svg'
import arrowUp from '../../assets/icons/arrow-up.svg'
import arrowUpRight from '../../assets/icons/arrow-up-right.svg'
import atSign from '../../assets/icons/at-sign.svg'
import ban from '../../assets/icons/ban.svg'
import bell from '../../assets/icons/bell.svg'
import bellOff from '../../assets/icons/bell-off.svg'
import bellRing from '../../assets/icons/bell-ring.svg'
import brainCircuit from '../../assets/icons/brain-circuit.svg'
import briefcase from '../../assets/icons/briefcase.svg'
import circleUserRound from '../../assets/icons/circle-user-round.svg'
import cloud from '../../assets/icons/cloud.svg'
import cloudUpload from '../../assets/icons/cloud-upload.svg'
import code from '../../assets/icons/code.svg'
import database from '../../assets/icons/database.svg'
import fileSignature from '../../assets/icons/file-signature.svg'
import fingerprint from '../../assets/icons/fingerprint.svg'
import folders from '../../assets/icons/folders.svg'
import globe from '../../assets/icons/globe.svg'
import graduationCap from '../../assets/icons/graduation-cap.svg'
import hardDrive from '../../assets/icons/hard-drive.svg'
import heartPulse from '../../assets/icons/heart-pulse.svg'
import house from '../../assets/icons/house.svg'
import keyRound from '../../assets/icons/key-round.svg'
import landmark from '../../assets/icons/landmark.svg'
import lifeBuoy from '../../assets/icons/life-buoy.svg'
import link from '../../assets/icons/link.svg'
import listChecks from '../../assets/icons/list-checks.svg'
import listPlus from '../../assets/icons/list-plus.svg'
import monitor from '../../assets/icons/monitor.svg'
import pkg from '../../assets/icons/package.svg'
import palette from '../../assets/icons/palette.svg'
import pipette from '../../assets/icons/pipette.svg'
import plugZap from '../../assets/icons/plug-zap.svg'
import receiptText from '../../assets/icons/receipt-text.svg'
import repeat from '../../assets/icons/repeat.svg'
import rotateCcw from '../../assets/icons/rotate-ccw.svg'
import scrollText from '../../assets/icons/scroll-text.svg'
import shield from '../../assets/icons/shield.svg'
import smartphone from '../../assets/icons/smartphone.svg'
import tags from '../../assets/icons/tags.svg'
import ticket from '../../assets/icons/ticket.svg'
import triangleAlert from '../../assets/icons/triangle-alert.svg'
import user from '../../assets/icons/user.svg'
import userCheck from '../../assets/icons/user-check.svg'
import userX from '../../assets/icons/user-x.svg'

export const si = {
  'activity': icon.activity,
  'arrow-down': arrowDown,
  'arrow-left': icon.back,
  'arrow-right': icon.arrowRight,
  'arrow-right-left': arrowRightLeft,
  'arrow-up': arrowUp,
  'arrow-up-right': arrowUpRight,
  'at-sign': atSign,
  'ban': ban,
  'bell': bell,
  'bell-off': bellOff,
  'bell-ring': bellRing,
  'brain-circuit': brainCircuit,
  'briefcase': briefcase,
  'calendar-days': icon.calendarDays,
  'check': icon.check,
  'chevron-left': icon.chevronLeft,
  'chevron-right': icon.chevronRight,
  'circle-alert': icon.alert,
  'circle-user-round': circleUserRound,
  'cloud': cloud,
  'cloud-upload': cloudUpload,
  'code': code,
  'contact-round': icon.contactRound,
  'copy': icon.copy,
  'database': database,
  'ellipsis': icon.ellipsis,
  'file-signature': fileSignature,
  'fingerprint': fingerprint,
  'folders': folders,
  'globe': globe,
  'graduation-cap': graduationCap,
  'hard-drive': hardDrive,
  'heart-pulse': heartPulse,
  'house': house,
  'info': icon.info,
  'key-round': keyRound,
  'landmark': landmark,
  'life-buoy': lifeBuoy,
  'link': link,
  'list-checks': listChecks,
  'list-plus': listPlus,
  'loader-circle': icon.loader,
  'log-out': icon.logOut,
  'mail': icon.mail,
  'mail-open': icon.mailOpen,
  'mail-plus': icon.mailPlus,
  'monitor': monitor,
  'moon': icon.moon,
  'package': pkg,
  'palette': palette,
  'pencil': icon.pencil,
  'pipette': pipette,
  'plug': icon.plug,
  'plug-zap': plugZap,
  'plus': icon.plus,
  'receipt-text': receiptText,
  'refresh-cw': icon.refresh,
  'repeat': repeat,
  'rotate-ccw': rotateCcw,
  'scroll-text': scrollText,
  'search': icon.search,
  'shield': shield,
  'shield-alert': icon.junk,
  'shield-check': icon.notJunk,
  'smartphone': smartphone,
  'sparkles': icon.sparkles,
  'sun': icon.sun,
  'tag': icon.tag,
  'tags': tags,
  'ticket': ticket,
  'trash-2': icon.trash,
  'triangle-alert': triangleAlert,
  'user': user,
  'user-check': userCheck,
  'user-x': userX,
  'users': icon.users,
  'x': icon.close,
} satisfies Record<string, ImageAsset>

export type SettingsIcon = keyof typeof si
