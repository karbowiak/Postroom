// The Lucide icons the contacts view uses, by name. Field specs name icons as strings (data/contacts.ts).
import type { ImageAsset } from 'nsh/types'
import { icon } from '../../ui/icons'
import usersRound from '../../assets/icons/users-round.svg'
import bookUser from '../../assets/icons/book-user.svg'
import phone from '../../assets/icons/phone.svg'
import briefcase from '../../assets/icons/briefcase.svg'
import cake from '../../assets/icons/cake.svg'
import messageSquare from '../../assets/icons/message-square.svg'
import atSign from '../../assets/icons/at-sign.svg'
import house from '../../assets/icons/house.svg'
import locate from '../../assets/icons/locate.svg'
import calendarHeart from '../../assets/icons/calendar-heart.svg'
import globe from '../../assets/icons/globe.svg'
import building from '../../assets/icons/building-2.svg'
import userRound from '../../assets/icons/user-round.svg'
import textCursorInput from '../../assets/icons/text-cursor-input.svg'
import stickyNote from '../../assets/icons/sticky-note.svg'
import heart from '../../assets/icons/heart.svg'
import flower from '../../assets/icons/flower.svg'
import smile from '../../assets/icons/smile.svg'
import audioLines from '../../assets/icons/audio-lines.svg'
import badge from '../../assets/icons/badge.svg'
import userCog from '../../assets/icons/user-cog.svg'
import messageCircle from '../../assets/icons/message-circle.svg'
import cloud from '../../assets/icons/cloud.svg'
import venusAndMars from '../../assets/icons/venus-and-mars.svg'
import languages from '../../assets/icons/languages.svg'
import tags from '../../assets/icons/tags.svg'
import github from '../../assets/icons/github.svg'
import linkedin from '../../assets/icons/linkedin.svg'
import instagram from '../../assets/icons/instagram.svg'
import facebook from '../../assets/icons/facebook.svg'
import twitter from '../../assets/icons/twitter.svg'
import youtube from '../../assets/icons/youtube.svg'
import link from '../../assets/icons/link.svg'
import camera from '../../assets/icons/camera.svg'
import idCard from '../../assets/icons/id-card.svg'
import map from '../../assets/icons/map.svg'
import userPlus from '../../assets/icons/user-plus.svg'

export const ci = {
  usersRound, bookUser, phone, chevronLeft: icon.chevronLeft, briefcase, tag: icon.tag, cake, clock: icon.clock,
  messageSquare, atSign, copy: icon.copy, mapPin: icon.mapPin, house, locate, calendarHeart, globe, building,
  userRound, textCursorInput, stickyNote, heart, flower, smile, audioLines, badge, userCog, messageCircle, cloud,
  venusAndMars, languages, tags, github, linkedin, instagram, facebook, twitter, youtube, link, searchX: icon.searchX,
  camera, idCard, info: icon.info, check: icon.check, map, calendar: icon.calendar, mail: icon.mail,
  mails: icon.mails, send: icon.send, search: icon.search, x: icon.close, pencil: icon.pencil, trash: icon.trash,
  userPlus, plus: icon.plus, star: icon.star, chevronDown: icon.down, chevronUp: icon.up, contactRound: icon.contactRound,
}

const byName: Record<string, ImageAsset> = {
  'users-round': usersRound, 'book-user': bookUser, 'phone': phone, 'chevron-left': icon.chevronLeft, 'briefcase': briefcase,
  'tag': icon.tag, 'cake': cake, 'clock': icon.clock, 'message-square': messageSquare, 'at-sign': atSign, 'copy': icon.copy,
  'map-pin': icon.mapPin, 'house': house, 'locate': locate, 'calendar-heart': calendarHeart, 'globe': globe, 'building-2': building,
  'user-round': userRound, 'text-cursor-input': textCursorInput, 'sticky-note': stickyNote, 'heart': heart, 'flower': flower,
  'smile': smile, 'audio-lines': audioLines, 'badge': badge, 'user-cog': userCog, 'message-circle': messageCircle,
  'cloud': cloud, 'venus-and-mars': venusAndMars, 'languages': languages, 'tags': tags, 'github': github,
  'linkedin': linkedin, 'instagram': instagram, 'facebook': facebook, 'twitter': twitter, 'youtube': youtube,
  'link': link, 'search-x': icon.searchX, 'camera': camera, 'id-card': idCard, 'info': icon.info, 'check': icon.check,
  'map': map, 'calendar': icon.calendar, 'mail': icon.mail, 'mails': icon.mails, 'send': icon.send,
  'search': icon.search, 'x': icon.close, 'pencil': icon.pencil, 'trash-2': icon.trash, 'user-plus': userPlus,
  'plus': icon.plus, 'star': icon.star, 'chevron-down': icon.down, 'chevron-up': icon.up, 'contact-round': icon.contactRound,
}

/** The asset for a Lucide icon name from a field spec, or a plain link icon. */
export const iconNamed = (name: string | undefined): ImageAsset => (name && byName[name]) || link
