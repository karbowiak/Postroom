/** Tag colours. Each maps to a scheme colour (or a hue shift of one) in main.css, so tags follow the theme. */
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
] as const
export type TagColor = (typeof tagColors)[number]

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
  icon: string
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
    icon: 'i-lucide-circle-alert',
    description:
      'Messages that ask you personally to do something: reply, approve, sign, pay or confirm, often by a deadline. Not automated marketing.',
  },
  {
    name: 'Bills',
    color: 'orange',
    icon: 'i-lucide-receipt-text',
    description:
      'Invoices and payment requests you still have to pay, due-date reminders and utility or subscription charges. Paid receipts belong in Purchases.',
  },
  {
    name: 'Deliveries',
    color: 'teal',
    icon: 'i-lucide-package',
    description:
      'Shipping confirmations, tracking updates, delivery notices and parcel pickup codes for actual orders.',
  },
  {
    name: 'Security',
    color: 'rose',
    icon: 'i-lucide-shield-alert',
    description:
      'Sign-in alerts, password resets, verification and two-factor codes, new-device notices and account security warnings.',
  },
  {
    name: 'Government',
    color: 'indigo',
    icon: 'i-lucide-landmark',
    description:
      'Official mail from public authorities: tax, municipality, digital post (such as e-Boks or MitID), licences, permits and benefits.',
  },
  {
    name: 'Home',
    color: 'lime',
    icon: 'i-lucide-house',
    description:
      'Housing and household matters: rent, mortgage, utilities, repairs, property, internet and home services.',
  },
  {
    name: 'Health',
    color: 'emerald',
    icon: 'i-lucide-heart-pulse',
    description:
      'Doctors, dentists, hospitals, pharmacies, prescriptions, test results and health insurance correspondence.',
  },
  {
    name: 'Events',
    color: 'fuchsia',
    icon: 'i-lucide-ticket',
    description:
      'Invitations, tickets and confirmations for events, concerts, appointments and meetings you are attending.',
  },
  {
    name: 'Jobs',
    color: 'blue',
    icon: 'i-lucide-briefcase',
    description:
      'Job alerts, recruiter outreach, applications, interviews and offers. Day-to-day work belongs in Work.',
  },
  {
    name: 'Promotions',
    color: 'amber',
    icon: 'i-lucide-tag',
    description:
      'Sales, discounts, coupons and product marketing from shops and brands. Editorial newsletters belong in Newsletters.',
  },
  {
    name: 'Social',
    color: 'sky',
    icon: 'i-lucide-users',
    description:
      'Notifications from social networks and communities: mentions, messages, follows, invitations and group activity.',
  },
  {
    name: 'Notifications',
    color: 'neutral',
    icon: 'i-lucide-bell',
    description:
      'Automated, non-marketing notices from apps and services: status changes, reminders, reports and system messages.',
  },
  {
    name: 'Subscriptions',
    color: 'violet',
    icon: 'i-lucide-repeat',
    description:
      'Sign-ups, renewals, plan changes, trial endings and cancellations for services you subscribe to.',
  },
  {
    name: 'Developer',
    color: 'teal',
    icon: 'i-lucide-code',
    description:
      'Code hosting, CI and deploy results, error tracking and developer tooling, such as GitHub, GitLab or Sentry.',
  },
  {
    name: 'Education',
    color: 'lime',
    icon: 'i-lucide-graduation-cap',
    description:
      'Schools, universities, courses, childcare and learning platforms, including messages about your children.',
  },
  {
    name: 'Contracts',
    color: 'indigo',
    icon: 'i-lucide-file-signature',
    description: 'Contracts, agreements, terms changes, legal notices and requests to sign documents.',
  },
]
export const tagLibrary: TagPreset[] = optionalTags.map(tag => ({
  ...tag,
  ...tagPresetDefaults(tag.name)!,
}))
