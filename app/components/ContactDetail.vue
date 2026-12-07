<script setup lang="ts">
import { useClipboardCopy } from '~/composables/useClipboardCopy'
import { type ContactField, contactFields, fieldSpec } from '../../shared/contact-fields'
import { type Contact, type ContactCard, contactPhotoUrl } from '~/composables/useContactEditing'
import { useNow } from '~/composables/useNow'
import {
  mailSearch,
  describeDate,
  displayHost,
  fieldTag,
  fieldText,
  formatAddress,
  formatPhone,
  genderLabel,
  localTime,
  profileLink,
  typeLabel,
} from '~/utils/contact-format'
import { personHue, personInitials } from '~/utils/people'

/** The summary renders at once; the full card fills in the rest when it arrives. */
const props = defineProps<{ contact: Contact; card?: ContactCard | null; name: string }>()
// Email opens Postroom's composer; the mailto link stays for copying and other apps.
const emit = defineEmits<{ edit: []; compose: [address: string] }>()
const copy = useClipboardCopy()

const fields = computed(() => props.card?.fields || [])
const all = (name: string) => fields.value.filter(field => field.name === name)
const first = (name: string) => all(name)[0]
const photo = computed(() => contactPhotoUrl(props.contact))
const org = computed(() => first('org')?.value.filter(Boolean) || [])
const headline = computed(() =>
  [first('title')?.value[0], org.value.join(' · ') || props.contact.organization]
    .filter(Boolean)
    .join(' at '),
)
const nicknames = computed(() => first('nickname')?.value || [])
const groups = computed(() => first('categories')?.value || [])
/** Until the full card arrives, the directory's summary stands in. */
const simple = (name: string, values: string[]): ContactField[] =>
  values.map(value => ({ name, value: [value], types: [], pref: false, label: '' }))
const emails = computed(() => (fields.value.length ? all('email') : simple('email', props.contact.emails)))
const phones = computed(() => (fields.value.length ? all('tel') : simple('tel', props.contact.phones)))
const primaryEmail = computed(() => (emails.value.find(field => field.pref) || emails.value[0])?.value[0])
const primaryPhone = computed(() => {
  const list = phones.value
  return (list.find(field => field.pref) || list.find(field => field.types.includes('cell')) || list[0])
    ?.value[0]
})
const mobile = computed(() => phones.value.find(field => field.types.includes('cell'))?.value[0])

const dates = computed(() =>
  fields.value
    .filter(field => fieldSpec(field.name)?.section === 'dates' && field.value[0])
    .map(field => ({ field, ...describeDate(field.value[0]!) })),
)
const nextBirthday = computed(() => {
  const birthday = dates.value.find(item => item.field.name === 'bday')
  return birthday && birthday.days !== undefined && birthday.days <= 30 ? birthday : null
})
const online = computed(() =>
  fields.value.filter(field => ['url', 'x-socialprofile', 'impp', 'cloud'].includes(field.name)),
)
const work = computed(() =>
  fields.value.filter(field => ['org', 'title', 'role', 'x-managersname'].includes(field.name)),
)
const personal = computed(() =>
  fields.value.filter(
    field =>
      [
        'n',
        'nickname',
        'gender',
        'related',
        'tz',
        'lang',
        'x-phonetic-first-name',
        'x-phonetic-last-name',
      ].includes(field.name) &&
      // The structured name repeats the heading unless it says something more.
      !(field.name === 'n' && personalText(field) === props.name),
  ),
)
const addresses = computed(() => all('adr'))
const geo = computed(() => first('geo'))
const custom = computed(() => fields.value.filter(field => fieldSpec(field.name)?.section === 'custom'))
const note = computed(() => first('note')?.value[0] || (fields.value.length ? '' : props.contact.note))

/** A clock that ticks once a minute, for the contact's local time. */
const now = useNow()
const zone = computed(() => first('tz')?.value[0] || '')
const zoneTime = computed(() => (zone.value ? localTime(zone.value, new Date(now.value)) : ''))

function fieldLabel(field: ContactField) {
  if (field.name === 'org') return 'Company'
  if (field.name === 'n') return 'Full name'
  if (field.name === 'related') return field.label || field.types.map(typeLabel).join(' · ') || 'Related'
  if (field.name === 'x-socialprofile') {
    return field.label || field.types.map(typeLabel).join(' · ') || 'Profile'
  }
  if (fieldSpec(field.name)?.section === 'custom') return field.label || field.name.replace(/^x-/, '')
  return fieldSpec(field.name)?.label || field.name
}
function personalText(field: ContactField) {
  if (field.name === 'n') {
    const [family = '', given = '', middle = '', prefix = '', suffix = ''] = field.value
    return [prefix, given, middle, family, suffix].filter(Boolean).join(' ')
  }
  if (field.name === 'gender') return genderLabel(field.value)
  return fieldText(field)
}
const onlineHref = (field: ContactField) => {
  const value = field.value[0] || ''
  if (field.name === 'impp') {
    return /^(xmpp|sip|skype|matrix|irc|aim|msnim|ymsgr):/i.test(value) ? value : null
  }
  if (field.name === 'cloud') return null
  return profileLink(value, field.types[0] || '')
}
const onlineIcon = (field: ContactField) => {
  const network = field.types[0] || ''
  const icons: Record<string, string> = {
    github: 'i-lucide-github',
    linkedin: 'i-lucide-linkedin',
    instagram: 'i-lucide-instagram',
    facebook: 'i-lucide-facebook',
    twitter: 'i-lucide-twitter',
    youtube: 'i-lucide-youtube',
    mastodon: 'i-lucide-at-sign',
  }
  return (
    (field.name === 'x-socialprofile' && icons[network]) || fieldSpec(field.name)?.icon || 'i-lucide-link'
  )
}

const hasDetails = computed(
  () =>
    !!(
      emails.value.length ||
      phones.value.length ||
      addresses.value.length ||
      online.value.length ||
      dates.value.length ||
      custom.value.length ||
      note.value
    ),
)
// Section cards each name a field kind, so the empty state can offer them by name.
const suggestions = [contactFields.email, contactFields.tel, contactFields.adr, contactFields.bday]
</script>

<template>
  <article class="pane-scroll cd" :style="personHue(name)">
    <header class="cd-hero">
      <div class="cd-backdrop" aria-hidden="true">
        <img v-if="photo" :src="photo" alt="" />
      </div>
      <div class="cd-hero-inner">
        <button
          type="button"
          class="avatar cd-photo"
          :aria-label="photo ? 'Change photo' : 'Add a photo'"
          @click="emit('edit')"
        >
          <img v-if="photo" :src="photo" alt="" />
          <template v-else>{{ personInitials(name) }}</template>
        </button>
        <div class="cd-heading">
          <h2>{{ name }}</h2>
          <p v-if="nicknames.length" class="cd-nickname">“{{ nicknames.join('”, “') }}”</p>
          <p v-if="headline" class="cd-headline"><UIcon name="i-lucide-briefcase" />{{ headline }}</p>
          <div v-if="groups.length || nextBirthday || zoneTime" class="cd-chips">
            <span v-for="group in groups" :key="group" class="cd-chip"
              ><UIcon name="i-lucide-tag" />{{ group }}</span
            >
            <span v-if="nextBirthday" class="cd-chip cd-chip-party"
              ><UIcon name="i-lucide-cake" />Birthday
              {{ nextBirthday.days === 0 ? 'today' : nextBirthday.detail.replace(/^\d+ /, '') }}</span
            >
            <span v-if="zoneTime" class="cd-chip" :title="zone"
              ><UIcon name="i-lucide-clock" />{{ zoneTime }} local time</span
            >
          </div>
        </div>
      </div>
      <div class="cd-actions">
        <UButton
          v-if="primaryEmail"
          :href="`mailto:${primaryEmail}`"
          icon="i-lucide-send"
          external
          @click.prevent="emit('compose', primaryEmail)"
        >
          Email
        </UButton>
        <UButton
          v-if="primaryPhone"
          :href="`tel:${primaryPhone}`"
          icon="i-lucide-phone"
          variant="soft"
          external
        >
          Call
        </UButton>
        <UButton v-if="mobile" :href="`sms:${mobile}`" icon="i-lucide-message-square" variant="soft" external>
          Message
        </UButton>
        <UButton
          v-if="primaryEmail"
          :to="mailSearch(primaryEmail)"
          icon="i-lucide-mails"
          variant="soft"
          color="neutral"
        >
          Find mail
        </UButton>
      </div>
    </header>

    <div class="cd-grid">
      <section v-if="emails.length || phones.length" class="cd-card">
        <h3><UIcon name="i-lucide-contact-round" />Contact</h3>
        <div v-for="(field, index) in emails" :key="`e${index}`" class="cd-row">
          <span class="cd-row-icon"><UIcon name="i-lucide-at-sign" /></span>
          <div class="cd-row-copy">
            <small v-if="fieldTag(field) || field.pref"
              >{{ fieldTag(field) || 'Email' }}<UIcon v-if="field.pref" name="i-lucide-star" class="cd-pref"
            /></small>
            <a :href="`mailto:${field.value[0]}`" @click.prevent="emit('compose', field.value[0]!)">{{
              field.value[0]
            }}</a>
          </div>
          <UButton
            icon="i-lucide-copy"
            variant="ghost"
            color="neutral"
            size="xs"
            :aria-label="`Copy ${field.value[0]}`"
            @click="copy(field.value[0]!, { success: 'Email address copied', icon: 'i-lucide-check' })"
          />
          <UButton
            :to="mailSearch(field.value[0]!)"
            icon="i-lucide-search"
            variant="ghost"
            color="neutral"
            size="xs"
            :aria-label="`Find mail with ${field.value[0]}`"
          />
        </div>
        <div v-for="(field, index) in phones" :key="`p${index}`" class="cd-row">
          <span class="cd-row-icon"><UIcon name="i-lucide-phone" /></span>
          <div class="cd-row-copy">
            <small v-if="fieldTag(field) || field.pref"
              >{{ fieldTag(field) || 'Phone' }}<UIcon v-if="field.pref" name="i-lucide-star" class="cd-pref"
            /></small>
            <a :href="`tel:${field.value[0]}`">{{ formatPhone(field.value[0]!) }}</a>
          </div>
          <UButton
            icon="i-lucide-copy"
            variant="ghost"
            color="neutral"
            size="xs"
            :aria-label="`Copy ${field.value[0]}`"
            @click="copy(field.value[0]!, { success: 'Phone number copied', icon: 'i-lucide-check' })"
          />
        </div>
      </section>

      <section v-if="addresses.length || geo" class="cd-card">
        <h3><UIcon name="i-lucide-map-pin" />{{ addresses.length > 1 ? 'Addresses' : 'Address' }}</h3>
        <template v-for="(field, index) in addresses" :key="`a${index}`">
          <div class="cd-row cd-row-top">
            <span class="cd-row-icon"><UIcon name="i-lucide-house" /></span>
            <div class="cd-row-copy">
              <small v-if="fieldTag(field)">{{ fieldTag(field) }}</small>
              <address>
                <span v-for="line in formatAddress(field.value)" :key="line">{{ line }}</span>
              </address>
            </div>
            <UButton
              icon="i-lucide-copy"
              variant="ghost"
              color="neutral"
              size="xs"
              aria-label="Copy address"
              @click="
                copy(formatAddress(field.value).join('\n'), {
                  success: 'Address copied',
                  icon: 'i-lucide-check',
                })
              "
            />
          </div>
          <CalendarEventMap class="cd-map" :location="formatAddress(field.value).join(', ')" />
        </template>
        <div v-if="geo" class="cd-row">
          <span class="cd-row-icon"><UIcon name="i-lucide-locate" /></span>
          <div class="cd-row-copy">
            <small>Location</small>
            <span>{{ geo.value[0] }}</span>
          </div>
        </div>
      </section>

      <section v-if="dates.length" class="cd-card">
        <h3><UIcon name="i-lucide-calendar-heart" />Dates</h3>
        <div v-for="(item, index) in dates" :key="`d${index}`" class="cd-row">
          <span class="cd-row-icon"
            ><UIcon :name="fieldSpec(item.field.name)?.icon || 'i-lucide-calendar'"
          /></span>
          <div class="cd-row-copy">
            <small>{{ fieldSpec(item.field.name)?.label }}</small>
            <span>{{ item.label }}</span>
          </div>
          <span v-if="item.detail && item.field.name !== 'deathdate'" class="cd-badge">
            {{
              item.field.name === 'bday' && item.turning
                ? `Turns ${item.detail}`
                : item.turning
                  ? `${item.turning} years ${item.detail.replace(/^\d+ /, '')}`
                  : item.detail
            }}
          </span>
        </div>
      </section>

      <section v-if="online.length" class="cd-card">
        <h3><UIcon name="i-lucide-globe" />Online</h3>
        <div v-for="(field, index) in online" :key="`o${index}`" class="cd-row">
          <span class="cd-row-icon"><UIcon :name="onlineIcon(field)" /></span>
          <div class="cd-row-copy">
            <small>{{ fieldTag(field) || fieldLabel(field) }}</small>
            <a
              v-if="onlineHref(field)"
              :href="onlineHref(field)!"
              target="_blank"
              rel="noopener noreferrer"
              >{{ displayHost(field.value[0] || '') }}</a
            >
            <span v-else>{{ field.value[0] }}</span>
          </div>
          <UButton
            icon="i-lucide-copy"
            variant="ghost"
            color="neutral"
            size="xs"
            :aria-label="`Copy ${field.value[0]}`"
            @click="copy(field.value[0]!, { success: fieldLabel(field) + ' copied', icon: 'i-lucide-check' })"
          />
        </div>
      </section>

      <section v-if="work.length" class="cd-card">
        <h3><UIcon name="i-lucide-building-2" />Work</h3>
        <dl class="cd-facts">
          <template v-for="(field, index) in work" :key="`w${index}`">
            <dt>{{ field.name === 'org' && field.value[1] ? 'Company · Department' : fieldLabel(field) }}</dt>
            <dd>{{ fieldText(field).replace(', ', ' · ') }}</dd>
          </template>
        </dl>
      </section>

      <section v-if="personal.length" class="cd-card">
        <h3><UIcon name="i-lucide-user-round" />Personal</h3>
        <dl class="cd-facts">
          <template v-for="(field, index) in personal" :key="`q${index}`">
            <dt>{{ fieldLabel(field) }}</dt>
            <dd>
              {{ personalText(field) }}
              <span v-if="field.name === 'tz' && zoneTime" class="muted"> · {{ zoneTime }} now</span>
            </dd>
          </template>
        </dl>
      </section>

      <section v-if="custom.length" class="cd-card">
        <h3><UIcon name="i-lucide-text-cursor-input" />More</h3>
        <dl class="cd-facts">
          <template v-for="(field, index) in custom" :key="`c${index}`">
            <dt>{{ fieldLabel(field) }}</dt>
            <dd>{{ field.value[0] }}</dd>
          </template>
        </dl>
      </section>

      <section v-if="note" class="cd-card cd-card-wide">
        <h3><UIcon name="i-lucide-sticky-note" />Notes</h3>
        <p class="cd-note">{{ note }}</p>
      </section>

      <section v-if="card && !hasDetails" class="cd-card cd-card-wide cd-empty">
        <p>Nothing else is saved for {{ name }} yet.</p>
        <UButton icon="i-lucide-plus" variant="soft" @click="emit('edit')">
          Add {{ suggestions.map(item => item.label.toLowerCase()).join(', ') }} and more
        </UButton>
      </section>
    </div>
  </article>
</template>

<style>
/* The address map, with the same map service buttons as calendar events. */
.cd-map {
  margin: 4px 0 8px 44px;
}

/* Phone: a centred card head with round actions, like the platform contact apps. */
@media (width < 700px) {
  .cd .cd-hero {
    padding: 20px 16px 16px;
  }

  .cd .cd-hero-inner {
    flex-flow: column nowrap;
    gap: 10px;
    align-items: center;
    padding-top: 36px;
    text-align: center;
  }

  .cd .cd-photo {
    --photo: 92px;

    width: var(--photo);
    height: var(--photo);
    margin: 0;
    font-size: calc(var(--photo) / 3);
    border-width: 3px;
    border-radius: 26px;
  }

  .cd .cd-heading h2 {
    font-size: var(--text-page);
  }

  .cd .cd-heading .cd-chips,
  .cd .cd-heading .cd-headline {
    justify-content: center;
  }

  .cd .cd-actions {
    gap: 10px;
    justify-content: center;
    margin-top: 14px;
  }

  .cd .cd-actions > :is(a, button) {
    flex-direction: column;
    gap: 4px;
    width: 72px;
    min-height: 60px;
    padding: 10px 4px 8px;
    font-size: var(--text-label);
    border-radius: 14px;
  }

  .cd .cd-actions > :is(a, button) > span:first-child {
    width: 20px;
    height: 20px;
  }
}

.cd {
  padding-bottom: 32px;
}

.cd-hero {
  position: relative;
  padding: 0 32px 24px;
  isolation: isolate;
}

/* The photo, blurred, washes the top of the card; without one, the person's hue does. */
.cd-backdrop {
  position: absolute;
  inset: 0 0 auto;
  z-index: -1;
  height: 190px;
  overflow: hidden;
  background:
    radial-gradient(120% 140% at 0% 0%, oklch(62% 0.13 var(--avatar-h) / 55%), transparent 60%),
    radial-gradient(90% 120% at 100% 0%, oklch(58% 0.12 calc(var(--avatar-h) + 70) / 45%), transparent 65%);
  mask-image: linear-gradient(180deg, black 30%, transparent);
}

.cd-backdrop img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  opacity: 0.55;
  filter: blur(36px) saturate(1.4);
  transform: scale(1.3);
}

.cd-hero-inner {
  display: flex;
  flex-wrap: wrap;
  gap: 24px;
  align-items: flex-end;
  padding-top: 72px;
}

.cd-photo {
  --photo: 152px;

  width: var(--photo);
  height: var(--photo);
  overflow: hidden;
  font-size: calc(var(--photo) / 3);
  cursor: pointer;
  border: 5px solid var(--card-solid);
  border-radius: 40px;
  box-shadow: 0 22px 50px -18px oklch(30% 0.1 var(--avatar-h) / 85%);
  transition: transform var(--duration-base);
}

.cd-photo:hover {
  transform: translateY(-2px) rotate(-1deg);
}

.cd-photo img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.cd-heading {
  flex: 1;
  min-width: min(100%, 220px);
  padding-bottom: 6px;
}

.cd-heading h2 {
  font-size: var(--text-display);
  font-weight: 700;
  line-height: 1.1;
  color: var(--ui-text-highlighted);
  letter-spacing: -0.025em;
  overflow-wrap: anywhere;
}

.cd-nickname {
  margin-top: 4px;
  font-size: var(--text-lead);
  font-style: italic;
  color: var(--muted);
}

.cd-headline {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-top: 8px;
  font-size: var(--text-body);
  color: var(--ui-text);
}

.cd-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 12px;
}

.cd-chip {
  display: inline-flex;
  gap: 4px;
  align-items: center;
  padding: 4px 10px;
  font-size: var(--text-meta);
  font-weight: 500;
  color: var(--ui-text);
  background: color-mix(in oklab, oklch(70% 0.12 var(--avatar-h)) 16%, transparent);
  border: 1px solid color-mix(in oklab, oklch(70% 0.12 var(--avatar-h)) 28%, transparent);
  border-radius: 999px;
}

.cd-chip-party {
  color: oklch(30% 0.08 30deg);
  background: linear-gradient(90deg, oklch(85% 0.12 30deg), oklch(86% 0.12 80deg));
  border-color: transparent;
}

.cd-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 22px;
}

.cd-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 320px), 1fr));
  gap: 14px;
  align-items: start;
  padding: 4px 32px 0;
}

.cd-card {
  display: grid;
  gap: 2px;
  min-width: 0;
  padding: 14px 14px 10px;
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
}

.cd-card-wide {
  grid-column: 1 / -1;
}

.cd-card h3 {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-bottom: 6px;
  font-size: var(--text-label);
  font-weight: 650;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.07em;
}

.cd-card h3 .iconify {
  color: oklch(55% 0.13 var(--avatar-h));
}

.dark .cd-card h3 .iconify {
  color: oklch(70% 0.13 var(--avatar-h));
}

.cd-row {
  display: flex;
  gap: 10px;
  align-items: center;
  min-width: 0;
  padding: 6px 0;
}

.cd-row-top {
  align-items: flex-start;
}

.cd-row-icon {
  display: grid;
  flex-shrink: 0;
  place-items: center;
  width: 32px;
  height: 32px;
  color: oklch(52% 0.13 var(--avatar-h));
  background: color-mix(in oklab, oklch(70% 0.12 var(--avatar-h)) 13%, transparent);
  border-radius: 10px;
}

.dark .cd-row-icon {
  color: oklch(72% 0.12 var(--avatar-h));
}

.cd-row-copy {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  font-size: var(--text-body);
  color: var(--ui-text-highlighted);
}

.cd-row-copy small {
  display: inline-flex;
  gap: 4px;
  align-items: center;
  font-size: var(--text-label);
  color: var(--muted);
}

.cd-row-copy a,
.cd-row-copy > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cd-row-copy a:hover {
  color: var(--accent);
}

.cd-row-copy address {
  display: flex;
  flex-direction: column;
  font-style: normal;
  line-height: 1.45;
}

.cd-pref {
  width: 11px;
  height: 11px;
  color: oklch(80% 0.15 85deg);
}

.cd-badge {
  flex-shrink: 0;
  padding: 2px 8px;
  font-size: var(--text-meta);
  color: var(--muted);
  white-space: nowrap;
  background: var(--subtle);
  border-radius: 999px;
}

.cd-facts {
  display: grid;
  grid-template-columns: minmax(90px, max-content) 1fr;
  gap: 8px 16px;
  padding: 4px 0;
  font-size: var(--text-body);
}

.cd-facts dt {
  color: var(--muted);
}

.cd-facts dd {
  min-width: 0;
  color: var(--ui-text-highlighted);
  overflow-wrap: anywhere;
}

.cd-note {
  font-family: var(--reading-font);
  font-size: var(--reading-size);
  line-height: 1.6;
  color: var(--ui-text-highlighted);
  white-space: pre-wrap;
}

.cd-empty {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  color: var(--muted);
}

/* On touch screens the email, phone or link fills its row's copy column, label included. */
@media (pointer: coarse) {
  .cd-row-copy {
    position: relative;
    align-self: stretch;
    justify-content: center;
    min-height: var(--touch-target);
  }

  .cd-row-copy > a::after {
    position: absolute;
    inset: 0;
    content: '';
  }
}

@media (width <= 720px) {
  .cd-hero,
  .cd-grid {
    padding-inline: 16px;
  }

  .cd-hero-inner {
    padding-top: 48px;
  }

  .cd-photo {
    --photo: 112px;

    width: var(--photo);
    height: var(--photo);
    font-size: calc(var(--photo) / 3);
    border-radius: 30px;
  }

  /* The name always sits under the photo, whatever the width of the phone. */
  .cd-heading {
    flex-basis: 100%;
  }

  .cd-heading h2 {
    font-size: var(--text-hero);
  }
}
</style>
