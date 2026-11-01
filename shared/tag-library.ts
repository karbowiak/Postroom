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

export type TagPreset = {
  name: string
  color: TagColor
  icon: string
  /** Written for the classifier: what belongs here, and what does not. */
  description: string
  /** Suggest showing it as a bundle above the message list. */
  bundle: boolean
}

/**
 * Ready-made tags beyond the six every install starts with. The descriptions draw lines against
 * neighbouring tags (Bills vs Finance, Promotions vs Newsletters) because the classifier relies on them.
 */
export const tagLibrary: TagPreset[] = [
  {
    name: 'Action needed',
    color: 'red',
    icon: 'i-lucide-circle-alert',
    description:
      'Messages that ask you personally to do something: reply, approve, sign, pay or confirm, often by a deadline. Not automated marketing.',
    bundle: true,
  },
  {
    name: 'Bills',
    color: 'orange',
    icon: 'i-lucide-receipt-text',
    description:
      'Invoices and payment requests you still have to pay, due-date reminders and utility or subscription charges. Paid receipts belong in Purchases.',
    bundle: true,
  },
  {
    name: 'Deliveries',
    color: 'teal',
    icon: 'i-lucide-package',
    description:
      'Shipping confirmations, tracking updates, delivery notices and parcel pickup codes for actual orders.',
    bundle: true,
  },
  {
    name: 'Security',
    color: 'rose',
    icon: 'i-lucide-shield-alert',
    description:
      'Sign-in alerts, password resets, verification and two-factor codes, new-device notices and account security warnings.',
    bundle: false,
  },
  {
    name: 'Government',
    color: 'indigo',
    icon: 'i-lucide-landmark',
    description:
      'Official mail from public authorities: tax, municipality, digital post (such as e-Boks or MitID), licences, permits and benefits.',
    bundle: true,
  },
  {
    name: 'Home',
    color: 'lime',
    icon: 'i-lucide-house',
    description:
      'Housing and household matters: rent, mortgage, utilities, repairs, property, internet and home services.',
    bundle: true,
  },
  {
    name: 'Health',
    color: 'emerald',
    icon: 'i-lucide-heart-pulse',
    description:
      'Doctors, dentists, hospitals, pharmacies, prescriptions, test results and health insurance correspondence.',
    bundle: false,
  },
  {
    name: 'Events',
    color: 'fuchsia',
    icon: 'i-lucide-ticket',
    description:
      'Invitations, tickets and confirmations for events, concerts, appointments and meetings you are attending.',
    bundle: false,
  },
  {
    name: 'Jobs',
    color: 'blue',
    icon: 'i-lucide-briefcase',
    description:
      'Job alerts, recruiter outreach, applications, interviews and offers. Day-to-day work belongs in Work.',
    bundle: false,
  },
  {
    name: 'Promotions',
    color: 'amber',
    icon: 'i-lucide-tag',
    description:
      'Sales, discounts, coupons and product marketing from shops and brands. Editorial newsletters belong in Newsletters.',
    bundle: true,
  },
  {
    name: 'Social',
    color: 'sky',
    icon: 'i-lucide-users',
    description:
      'Notifications from social networks and communities: mentions, messages, follows, invitations and group activity.',
    bundle: false,
  },
  {
    name: 'Notifications',
    color: 'neutral',
    icon: 'i-lucide-bell',
    description:
      'Automated, non-marketing notices from apps and services: status changes, reminders, reports and system messages.',
    bundle: false,
  },
  {
    name: 'Subscriptions',
    color: 'violet',
    icon: 'i-lucide-repeat',
    description:
      'Sign-ups, renewals, plan changes, trial endings and cancellations for services you subscribe to.',
    bundle: false,
  },
  {
    name: 'Developer',
    color: 'teal',
    icon: 'i-lucide-code',
    description:
      'Code hosting, CI and deploy results, error tracking and developer tooling, such as GitHub, GitLab or Sentry.',
    bundle: false,
  },
  {
    name: 'Education',
    color: 'lime',
    icon: 'i-lucide-graduation-cap',
    description:
      'Schools, universities, courses, childcare and learning platforms, including messages about your children.',
    bundle: false,
  },
  {
    name: 'Contracts',
    color: 'indigo',
    icon: 'i-lucide-file-signature',
    description: 'Contracts, agreements, terms changes, legal notices and requests to sign documents.',
    bundle: false,
  },
]
