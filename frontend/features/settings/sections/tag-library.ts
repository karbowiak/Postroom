// The tag library, ported from the reference (shared/tag-library.ts, tagIcon in
// app/utils/inbox-cards.ts): tag colors, ready-made tags with classifier descriptions, and icons.
import type { ImageAsset } from 'nsh/types'
import type { TagColor } from '../../../api/types'
import newspaper from '../../../assets/icons/newspaper.svg'
import plane from '../../../assets/icons/plane.svg'
import shoppingBag from '../../../assets/icons/shopping-bag.svg'
import userRound from '../../../assets/icons/user-round.svg'
import { si } from '../icons'
import type { SettingsIcon } from '../icons'

/** Tag colors. Each maps to a scheme color (or a hue shift of one) in main.css, so tags follow the theme. */
export const tagColors = [
  'emerald',
  'lime',
  'teal',
  'sky',
  'blue',
  'indigo',
  'violet',
  'fuchsia',
  'rose',
  'red',
  'orange',
  'amber',
  'neutral',
] as const satisfies readonly TagColor[]
export type { TagColor }
// Defaults for new preset definitions. Migration 0021 has its own frozen copy of these ranks.
const tagPresetDefaultsV1 = {
  'action needed': { priority: 220, bundle: false },
  security: { priority: 210, bundle: false },
  bills: { priority: 200, bundle: true },
  deliveries: { priority: 190, bundle: true },
  government: { priority: 180, bundle: true },
  health: { priority: 170, bundle: false },
  travel: { priority: 160, bundle: true },
  events: { priority: 150, bundle: false },
  contracts: { priority: 140, bundle: false },
  jobs: { priority: 130, bundle: false },
  home: { priority: 120, bundle: true },
  education: { priority: 110, bundle: false },
  personal: { priority: 100, bundle: false },
  work: { priority: 90, bundle: false },
  subscriptions: { priority: 80, bundle: true },
  purchases: { priority: 70, bundle: true },
  finance: { priority: 60, bundle: true },
  developer: { priority: 50, bundle: false },
  notifications: { priority: 40, bundle: true },
  social: { priority: 30, bundle: true },
  newsletters: { priority: 20, bundle: true },
  promotions: { priority: 10, bundle: true },
} satisfies Record<string, { priority: number; bundle: boolean }>

const presetDefaults = new Map(Object.entries(tagPresetDefaultsV1))
export const tagPresetDefaults = (name: string) => presetDefaults.get(name.toLowerCase())

export type TagPreset = {
  name: string
  color: TagColor
  icon: SettingsIcon
  /** Written for the classifier: what belongs here, and what does not. */
  description: string
  priority: number
  /** Group matching messages in the card inbox by default. */
  bundle: boolean
}

/**
 * Ready-made tags beyond the six every install starts with. The descriptions draw lines against
 * neighbouring tags (Bills vs Finance, Promotions vs Newsletters) because the classifier relies on them.
 */
const optionalTags: Omit<TagPreset, 'bundle' | 'priority'>[] = [
  {
    name: 'Action needed',
    color: 'red',
    icon: 'circle-alert',
    description:
      'Messages that ask you personally to do something: reply, approve, sign, pay or confirm, often by a deadline. Not automated marketing.',
  },
  {
    name: 'Bills',
    color: 'orange',
    icon: 'receipt-text',
    description:
      'Invoices and payment requests you still have to pay, due-date reminders and utility or subscription charges. Paid receipts belong in Purchases.',
  },
  {
    name: 'Deliveries',
    color: 'teal',
    icon: 'package',
    description:
      'Shipping confirmations, tracking updates, delivery notices and parcel pickup codes for actual orders.',
  },
  {
    name: 'Security',
    color: 'rose',
    icon: 'shield-alert',
    description:
      'Sign-in alerts, password resets, verification and two-factor codes, new-device notices and account security warnings.',
  },
  {
    name: 'Government',
    color: 'indigo',
    icon: 'landmark',
    description:
      'Official mail from public authorities: tax, municipality, digital post (such as e-Boks or MitID), licences, permits and benefits.',
  },
  {
    name: 'Home',
    color: 'lime',
    icon: 'house',
    description:
      'Housing and household matters: rent, mortgage, utilities, repairs, property, internet and home services.',
  },
  {
    name: 'Health',
    color: 'emerald',
    icon: 'heart-pulse',
    description:
      'Doctors, dentists, hospitals, pharmacies, prescriptions, test results and health insurance correspondence.',
  },
  {
    name: 'Events',
    color: 'fuchsia',
    icon: 'ticket',
    description:
      'Invitations, tickets and confirmations for events, concerts, appointments and meetings you are attending.',
  },
  {
    name: 'Jobs',
    color: 'blue',
    icon: 'briefcase',
    description:
      'Job alerts, recruiter outreach, applications, interviews and offers. Day-to-day work belongs in Work.',
  },
  {
    name: 'Promotions',
    color: 'amber',
    icon: 'tag',
    description:
      'Sales, discounts, coupons and product marketing from shops and brands. Editorial newsletters belong in Newsletters.',
  },
  {
    name: 'Social',
    color: 'sky',
    icon: 'users',
    description:
      'Notifications from social networks and communities: mentions, messages, follows, invitations and group activity.',
  },
  {
    name: 'Notifications',
    color: 'neutral',
    icon: 'bell',
    description:
      'Automated, non-marketing notices from apps and services: status changes, reminders, reports and system messages.',
  },
  {
    name: 'Subscriptions',
    color: 'violet',
    icon: 'repeat',
    description:
      'Sign-ups, renewals, plan changes, trial endings and cancellations for services you subscribe to.',
  },
  {
    name: 'Developer',
    color: 'teal',
    icon: 'code',
    description:
      'Code hosting, CI and deploy results, error tracking and developer tooling, such as GitHub, GitLab or Sentry.',
  },
  {
    name: 'Education',
    color: 'lime',
    icon: 'graduation-cap',
    description:
      'Schools, universities, courses, childcare and learning platforms, including messages about your children.',
  },
  {
    name: 'Contracts',
    color: 'indigo',
    icon: 'file-signature',
    description: 'Contracts, agreements, terms changes, legal notices and requests to sign documents.',
  },
]
export const tagLibrary: TagPreset[] = optionalTags.map(tag => ({
  ...tag,
  ...tagPresetDefaults(tag.name)!,
}))

// The six tags every account starts with are not in the optional library.
const starterIcons: Record<string, ImageAsset> = {
  personal: userRound, work: si.briefcase, travel: plane, purchases: shoppingBag, finance: si.landmark, newsletters: newspaper,
}

/** Preset tags have icons; a custom tag uses the generic one. */
export function tagIcon(name: string): ImageAsset {
  const key = name.toLowerCase()
  const preset = tagLibrary.find(item => item.name.toLowerCase() === key)
  return starterIcons[key] ?? (preset ? si[preset.icon] : si.tag)
}
