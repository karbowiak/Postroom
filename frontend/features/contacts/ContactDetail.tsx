// The contact pane, the reference's `.ppl-detail` with ContactDetail.vue: a toolbar, a hero washed in
// the person's hue, quick actions, then cards for contact details, addresses, dates, online
// profiles, work, personal facts, custom fields and notes.
import { computed, effect, openUrl, Scroll, signal, untracked, View, windowSize } from 'nsh'
import { Text } from '../../ui/text'
import type { ImageAsset } from 'nsh/types'
import {
  describeDate, displayHost, displayName, fieldLabel, fieldSpec, fieldTag, fieldText, formatAddress, formatPhone,
  localTime, mapLink, normalizeField, onlineHref, personalText,
} from '../../data/contacts'
import type { ContactEntry, ContactField } from '../../data/contacts'
import { useWorkspace } from '../../state/workspace'
import { Button } from '../../ui/controls'
import { ConfirmModal } from '../../ui/Modal'
import { oklchToRgba } from '../../ui/palette'
import { Icon, Pane, Spacer } from '../../ui/primitives'
import { isPhone, tokenColor, focusRing } from '../../ui/theme'
import { ci, iconNamed } from './icons'
import { useComposer } from '../../state/composer'
import { PlaceMap } from '../../ui/PlaceMap'
import { ContactAvatar, hueColor, tint } from './look'
import { formatCount } from '../../data/format'
import { lookClass } from '../../ui/look'
import { readingStyle } from '../../ui/fonts'

/** Opens Mail on a search for the address: the reference's `mailSearch` link. */
export function useFindMail() {
  const workspace = useWorkspace()
  return (email: string) => {
    workspace.mail.search.set(email)
    workspace.go('mail')
  }
}

function useCopy() {
  const { toasts } = useWorkspace()
  return (text: string, success: string) => toasts.copyText(text, { title: success, tone: 'success', duration: 2500 })
}

function useOpen() {
  const { toasts } = useWorkspace()
  return (url: string) => openUrl(url).then(
    result => { if (!result.opened) toasts.notify({ title: 'No app on this device opens that link', tone: 'warning' }) },
    () => toasts.notify({ title: 'This app may not open that link', tone: 'warning' }),
  )
}

// ── Cards ────────────────────────────────────────────────────────────────────

function Card(props: { title: string; icon: ImageAsset; name: string; children?: any; testID?: string; class?: string }) {
  return <View testID={props.testID} class={lookClass('gap-0.5 min-w-0 rounded-card border border-border bg-card px-3.5 pt-3.5 pb-2.5 ' + (props.class ?? ''))}>
    <View class="flex-row items-center gap-2 mb-1.5">
      <Icon src={props.icon} size={13} color={tint.heading(props.name)} />
      <Text class="text-label font-semibold uppercase tracking-[0.07em] text-muted-foreground">{props.title}</Text>
    </View>
    {props.children}
  </View>
}

/** One value in a card: a tinted icon tile, a small label over the value, then its buttons. */
function Row(props: { name: string; icon: ImageAsset; tag?: string; pref?: boolean; top?: boolean; children?: any; tools?: any; testID?: string }) {
  return <View testID={props.testID} class={'flex-row gap-2.5 min-w-0 py-1.5 ' + (props.top ? 'items-start' : 'items-center')}>
    <View class={lookClass("w-8 h-8 shrink-0 items-center justify-center rounded-row")} style={{ backgroundColor: tint.wash(props.name) }}>
      <Icon src={props.icon} size={16} color={tint.icon(props.name)} />
    </View>
    <View class="flex-1 min-w-0">
      {props.tag || props.pref ? <View class="flex-row items-center gap-1">
        <Text class="text-label text-muted-foreground">{props.tag || ''}</Text>
        {props.pref ? <Icon src={ci.star} size={11} color={oklchToRgba(0.8, 0.15, 85)} /> : null}
      </View> : null}
      {props.children}
    </View>
    {props.tools ?? null}
  </View>
}

const Value = (props: { text: string; link?: boolean; press?: () => void; testID?: string }) =>
  <Text testID={props.testID} role={props.press ? 'link' : undefined} focusable={!!props.press} onPress={props.press}
    class={(props.press ? focusRing + ' ' : '') + ('text-body text-foreground-strong truncate ' + (props.press ? 'hover:text-primary' : ''))}>{props.text}</Text>

const Tool = (props: { icon: ImageAsset; label: string; press: () => void }) =>
  <Button icon={props.icon} variant="ghost" tone="neutral" size="xs" accessibilityLabel={props.label} press={props.press} />

/** A definition list: label column, value column. */
function Facts(props: { rows: { label: string; value: string }[] }) {
  return <View class="gap-2 py-1">
    {props.rows.map(row => <View class="flex-row gap-4">
      <Text class="text-body text-muted-foreground" style={{ minWidth: 90, maxWidth: 180 }}>{row.label}</Text>
      <Text class="flex-1 min-w-0 text-body text-foreground-strong">{row.value}</Text>
    </View>)}
  </View>
}

const socialIcons: Record<string, ImageAsset> = {
  github: ci.github, linkedin: ci.linkedin, instagram: ci.instagram, facebook: ci.facebook, twitter: ci.twitter, youtube: ci.youtube, mastodon: ci.atSign,
}

/** The cards are laid out as the reference's auto-fill grid: columns of at least 320pt, wide cards on a row of their own. */
function CardGrid(props: { cards: { wide?: boolean; render: () => any }[] }) {
  const width = signal(0)
  const ready = computed(() => width() > 0)
  const columns = computed(() => Math.max(1, Math.floor((width() + 14) / (320 + 14))))
  const rows = computed(() => {
    const cols = columns()
    const out: { wide?: boolean; renders: (() => any)[] }[] = []
    let current: (() => any)[] = []
    for (const card of props.cards) {
      if (card.wide) {
        if (current.length) out.push({ renders: current })
        current = []
        out.push({ wide: true, renders: [card.render] })
        continue
      }
      current.push(card.render)
      if (current.length === cols) { out.push({ renders: current }); current = [] }
    }
    if (current.length) out.push({ renders: current })
    return out
  })
  return <View class="gap-3.5" onLayout={event => width.set(event.bounds.size.width)}>
    {ready() ? rows().map(row => <View class="flex-row items-start gap-3.5">
      {row.renders.map(render => <View class="flex-1 min-w-0">{render()}</View>)}
      {row.wide ? null : Array.from({ length: columns() - row.renders.length }, () => <View class="flex-1" />)}
    </View>) : null}
  </View>
}

// ── The contact ──────────────────────────────────────────────────────────────

/** The summary renders at once; the full card fills in the rest when it arrives. */
export function ContactBody() {
  const { contacts, now } = useWorkspace()
  // The pane unmounts this when no one is open; until then, keep the last entry rather than read null.
  let last: ContactEntry | null = null
  const entry = computed(() => (last = contacts.active() ?? last)!)
  const props = { get contact() { return entry() } }
  const copy = useCopy()
  const open = useOpen()
  const findMail = useFindMail()
  const composer = useComposer()
  const name = () => displayName(props.contact)
  const card = () => {
    const detail = contacts.card.data()
    return detail?.id === props.contact.id ? detail : null
  }
  const fields = () => (card()?.fields ?? []).map(normalizeField)
  const all = (field: string) => fields().filter(item => item.name === field)
  const first = (field: string) => all(field)[0]
  const simple = (field: string, values: string[]): ContactField[] => values.map(value => ({ name: field, value: [value], types: [], pref: false, label: '' }))
  const org = () => first('org')?.value.filter(Boolean) ?? []
  const headline = () => [first('title')?.value[0], org().join(' · ') || props.contact.organization].filter(Boolean).join(' at ')
  const nicknames = () => first('nickname')?.value.filter(Boolean) ?? []
  const groups = () => first('categories')?.value.filter(Boolean) ?? []
  const emails = () => card() ? all('email') : simple('email', props.contact.emails)
  const phones = () => card() ? all('tel') : simple('tel', props.contact.phones)
  const primaryEmail = () => (emails().find(item => item.pref) ?? emails()[0])?.value[0]
  const primaryPhone = () => (phones().find(item => item.pref) ?? phones().find(item => item.types.includes('cell')) ?? phones()[0])?.value[0]
  const mobile = () => phones().find(item => item.types.includes('cell'))?.value[0]
  const dates = () => fields().filter(item => fieldSpec(item.name)?.section === 'dates' && item.value[0])
    .map(item => ({ field: item, ...describeDate(item.value[0]!, now()) }))
  const nextBirthday = () => {
    const birthday = dates().find(item => item.field.name === 'bday')
    return birthday && birthday.days !== undefined && birthday.days <= 30 ? birthday : null
  }
  const online = () => fields().filter(item => ['url', 'x-socialprofile', 'impp', 'cloud'].includes(item.name))
  const work = () => fields().filter(item => ['org', 'title', 'role', 'x-managersname'].includes(item.name))
  const personal = () => fields().filter(item =>
    ['n', 'nickname', 'gender', 'related', 'tz', 'lang', 'x-phonetic-first-name', 'x-phonetic-last-name'].includes(item.name)
    && !(item.name === 'n' && personalText(item) === name()))
  const addresses = () => all('adr')
  /** Whether the person asked to see the address on a map (reset per contact). */
  const showMap = signal(false)
  effect(() => { props.contact.id; untracked(() => showMap.set(false)) })
  const geo = () => first('geo')
  const custom = () => fields().filter(item => fieldSpec(item.name)?.section === 'custom')
  const note = () => first('note')?.value[0] ?? ''
  const zone = () => first('tz')?.value[0] ?? ''
  const zoneTime = () => zone() ? localTime(zone(), now()) : ''
  const hasDetails = () => !!(emails().length || phones().length || addresses().length || online().length || dates().length || custom().length || note())
  const phone = () => isPhone()
  const narrow = () => windowSize().width <= 720

  const hasContactCard = computed(() => Boolean(emails().length || phones().length))
  const hasAddressCard = computed(() => Boolean(addresses().length || geo()))
  const hasDatesCard = computed(() => dates().length > 0)
  const hasOnlineCard = computed(() => online().length > 0)
  const hasWorkCard = computed(() => work().length > 0)
  const hasPersonalCard = computed(() => personal().length > 0)
  const hasCustomCard = computed(() => custom().length > 0)
  const hasNoteCard = computed(() => Boolean(note()))
  const showEmptyCard = computed(() => Boolean(card() && !hasDetails()))

  const cards = computed(() => {
    const out: { wide?: boolean; render: () => any }[] = []
    if (hasContactCard()) out.push({ render: () => <Card testID="card-contact" title="Contact" icon={ci.contactRound} name={name()}>
      {emails().map(item => <Row name={name()} icon={ci.atSign} tag={fieldTag(item) || (item.pref ? 'Email' : '')} pref={item.pref}
        tools={<>
          <Tool icon={ci.copy} label={'Copy ' + item.value[0]} press={() => copy(item.value[0]!, 'Email address copied')} />
          <Tool icon={ci.search} label={'Find mail with ' + item.value[0]} press={() => findMail(item.value[0]!)} />
        </>}>
        <Value text={item.value[0]!} press={() => findMail(item.value[0]!)} />
      </Row>)}
      {phones().map(item => <Row name={name()} icon={ci.phone} tag={fieldTag(item) || (item.pref ? 'Phone' : '')} pref={item.pref}
        tools={<Tool icon={ci.copy} label={'Copy ' + item.value[0]} press={() => copy(item.value[0]!, 'Phone number copied')} />}>
        <Value text={formatPhone(item.value[0]!)} press={() => open('tel:' + item.value[0]!.replace(/\s/g, ''))} />
      </Row>)}
    </Card> })
    if (hasAddressCard()) out.push({ render: () => <Card testID="card-address" title={addresses().length > 1 ? 'Addresses' : 'Address'} icon={ci.mapPin} name={name()}>
      {addresses().map(item => <Row name={name()} icon={ci.house} tag={fieldTag(item)} top tools={<>
        <Tool icon={ci.map} label="Open in a map" press={() => open(mapLink(item.value))} />
        <Tool icon={ci.copy} label="Copy address" press={() => copy(formatAddress(item.value).join('\n'), 'Address copied')} />
      </>}>
        <View>{formatAddress(item.value).map(line => <Text class="text-body text-foreground-strong leading-[1.45]">{line}</Text>)}</View>
      </Row>)}
      {geo() ? <Row name={name()} icon={ci.locate} tag="Location"><Value text={geo()!.value[0] ?? ''} /></Row> : null}
      {/* The first address on a map, only when asked: the lookup sends the address to the geocoder. */}
      {addresses().length ? <View testID="contact-map" class="px-3 pb-3">
        {showMap()
          ? <PlaceMap location={formatAddress(addresses()[0]!.value).join(', ')} />
          : <Button testID="show-address-map" label="Show address on map" icon={ci.map} variant="soft" tone="neutral" size="sm" press={() => showMap.set(true)} />}
      </View> : null}
    </Card> })
    if (hasDatesCard()) out.push({ render: () => <Card testID="card-dates" title="Dates" icon={ci.calendarHeart} name={name()}>
      {dates().map(item => <Row name={name()} icon={iconNamed(fieldSpec(item.field.name)?.icon)} tag={fieldSpec(item.field.name)?.label}
        tools={item.detail && item.field.name !== 'deathdate' ? <View class="shrink-0 rounded-full bg-muted px-2 py-0.5">
          <Text class="text-meta text-muted-foreground">{item.field.name === 'bday' && item.turning ? `Turns ${item.detail}`
            : item.turning ? `${item.turning} years ${item.detail.replace(/^\d+ /, '')}` : item.detail}</Text>
        </View> : null}>
        <Value text={item.label} />
      </Row>)}
    </Card> })
    if (hasOnlineCard()) out.push({ render: () => <Card testID="card-online" title="Online" icon={ci.globe} name={name()}>
      {online().map(item => <Row name={name()} icon={(item.name === 'x-socialprofile' && socialIcons[item.types[0] ?? '']) || iconNamed(fieldSpec(item.name)?.icon)}
        tag={fieldTag(item) || fieldLabel(item)}
        tools={<Tool icon={ci.copy} label={'Copy ' + item.value[0]} press={() => copy(item.value[0]!, fieldLabel(item) + ' copied')} />}>
        {onlineHref(item) ? <Value text={displayHost(item.value[0] ?? '')} press={() => open(onlineHref(item)!)} /> : <Value text={item.value[0] ?? ''} />}
      </Row>)}
    </Card> })
    if (hasWorkCard()) out.push({ render: () => <Card testID="card-work" title="Work" icon={ci.building} name={name()}>
      <Facts rows={work().map(item => ({ label: item.name === 'org' && item.value[1] ? 'Company · Department' : fieldLabel(item), value: fieldText(item).replace(', ', ' · ') }))} />
    </Card> })
    if (hasPersonalCard()) out.push({ render: () => <Card testID="card-personal" title="Personal" icon={ci.userRound} name={name()}>
      <Facts rows={personal().map(item => ({ label: fieldLabel(item), value: personalText(item) + (item.name === 'tz' && zoneTime() ? ` · ${zoneTime()} now` : '') }))} />
    </Card> })
    if (hasCustomCard()) out.push({ render: () => <Card testID="card-custom" title="More" icon={ci.textCursorInput} name={name()}>
      <Facts rows={custom().map(item => ({ label: fieldLabel(item), value: item.value[0] ?? '' }))} />
    </Card> })
    if (hasNoteCard()) out.push({ wide: true, render: () => <Card testID="card-notes" title="Notes" icon={ci.stickyNote} name={name()}>
      <Text class="text-foreground-strong" style={readingStyle()}>{note()}</Text>
    </Card> })
    if (showEmptyCard()) out.push({ wide: true, render: () => <View class={lookClass("flex-row flex-wrap items-center justify-between gap-3 rounded-card border border-border bg-card p-3.5")}>
      <Text class="text-body text-muted-foreground">{`Nothing else is saved for ${name()} yet.`}</Text>
      <Button icon={ci.plus} variant="soft" label="Add email, phone, address, birthday and more" press={() => contacts.editor.set({ id: props.contact.id })} />
    </View> })
    return out
  })

  const chip = (icon: ImageAsset, label: string, party = false) => <View class="flex-row items-center gap-1 rounded-full border px-2.5 py-1" style={party
    ? { backgroundImage: `linear-gradient(90deg, ${oklchToRgba(0.85, 0.12, 30)}, ${oklchToRgba(0.86, 0.12, 80)})`, borderColor: 'transparent' }
    : { backgroundColor: tint.wash(name(), 0.16), borderColor: tint.edge(name()) }}>
    <Icon src={icon} size={12} color={party ? oklchToRgba(0.3, 0.08, 30) : tokenColor('foreground')} />
    <Text class={'text-meta font-medium ' + (party ? '' : 'text-foreground')} style={party ? { color: oklchToRgba(0.3, 0.08, 30) } : undefined}>{label}</Text>
  </View>

  const photo = () => phone() ? 92 : narrow() ? 112 : 152
  return <Scroll testID="contact-detail" class="flex-1">
    <View class={'pb-8 ' + (narrow() ? '' : '')}>
      <View class={phone() ? 'px-4 pt-5 pb-4' : narrow() ? 'px-4 pb-6' : 'px-8 pb-6'}>
        {/* The person's hue washes the top of the card. */}
        <View class="absolute left-0 right-0 top-0" style={{
          height: 190,
          backgroundImage: `radial-gradient(ellipse at 0% 0%, ${hueColor(name(), 62, 0.13, 0.55)}, transparent 70%), radial-gradient(ellipse at 100% 0%, ${hueColor(name(), 58, 0.12, 0.45, 70)}, transparent 75%)`,
          maskImage: 'linear-gradient(180deg, black 30%, transparent)',
        }} />
        <View class={phone() ? 'items-center gap-2.5 pt-9' : 'flex-row flex-wrap items-end gap-6 ' + (narrow() ? 'pt-12' : 'pt-[72px]')}>
          <View class={focusRing} role="button" focusable accessibilityLabel={props.contact.hasPhoto ? 'Change photo' : 'Add a photo'} onPress={() => contacts.editor.set({ id: props.contact.id })}>
            <ContactAvatar name={name()} photo={props.contact} size={photo()} radius={phone() ? 26 : narrow() ? 30 : 40} border={phone() ? 3 : 5} class="border-card" />
          </View>
          <View class={(phone() ? 'items-center w-full' : narrow() ? 'w-full' : 'flex-1 min-w-[220px]') + ' pb-1.5'}>
            <Text testID="contact-name" class={(phone() ? 'text-page text-center' : narrow() ? 'text-hero' : 'text-display') + ' font-bold leading-[1.1] tracking-[-0.025em] text-foreground-strong'}>{name()}</Text>
            {nicknames().length ? <Text class="mt-1 text-lead italic text-muted-foreground">{'“' + nicknames().join('”, “') + '”'}</Text> : null}
            {headline() ? <View class={'flex-row items-center gap-2 mt-2 max-w-full ' + (phone() ? 'justify-center' : '')}>
              {/* Centered on a phone, a headline that wraps would leave the icon stranded at its far side. */}
              {phone() ? null : <Icon src={ci.briefcase} size={15} color={tokenColor('foreground')} />}
              <Text class={'shrink min-w-0 text-body text-foreground ' + (phone() ? 'text-center' : '')}>{headline()}</Text>
            </View> : null}
            {groups().length || nextBirthday() || zoneTime() ? <View testID="contact-chips" class={'flex-row flex-wrap gap-1.5 mt-3 ' + (phone() ? 'justify-center' : '')}>
              {groups().map(group => chip(ci.tag, group))}
              {nextBirthday() ? chip(ci.cake, 'Birthday ' + (nextBirthday()!.days === 0 ? 'today' : nextBirthday()!.detail.replace(/^\d+ /, '')), true) : null}
              {zoneTime() ? chip(ci.clock, `${zoneTime()} local time`) : null}
            </View> : null}
          </View>
        </View>
        <View class={'flex-row flex-wrap ' + (phone() ? 'justify-center gap-2.5 mt-3.5' : 'gap-2 mt-[22px]')}>
          {primaryEmail() ? <Action phone={phone()} icon={ci.send} label="Email" variant="solid" press={() => composer.open('new', undefined, { to: [`${name()} <${primaryEmail()!}>`] })} /> : null}
          {primaryPhone() ? <Action phone={phone()} icon={ci.phone} label="Call" variant="soft" press={() => open('tel:' + primaryPhone()!.replace(/\s/g, ''))} /> : null}
          {mobile() ? <Action phone={phone()} icon={ci.messageSquare} label="Message" variant="soft" press={() => open('sms:' + mobile()!.replace(/\s/g, ''))} /> : null}
          {primaryEmail() ? <Action phone={phone()} icon={ci.mails} label="Find mail" variant="soft" tone="neutral" press={() => findMail(primaryEmail()!)} /> : null}
        </View>
      </View>
      <View class={'pt-1 ' + (narrow() ? 'px-4' : 'px-8')}>
        <CardGrid cards={cards()} />
      </View>
    </View>
  </Scroll>
}

/** A hero action: a button on wide screens, a round tile with the label under its icon on a phone. */
function Action(props: { icon: ImageAsset; label: string; variant: 'solid' | 'soft'; tone?: 'neutral'; phone: boolean; press: () => void }) {
  return <>{props.phone
    ? <View role="button" focusable accessibilityLabel={props.label} onPress={props.press}
      class={lookClass(focusRing + ' ' + ('items-center justify-center gap-1 rounded-card w-[72px] min-h-[60px] px-1 pt-2.5 pb-2 '
        + (props.variant === 'solid' ? 'bg-primary' : props.tone === 'neutral' ? 'bg-muted' : 'bg-primary/12')))}>
      <Icon src={props.icon} size={20} color={tokenColor(props.variant === 'solid' ? 'primary-foreground' : props.tone === 'neutral' ? 'foreground-strong' : 'primary')} />
      <Text class={'text-label font-medium ' + (props.variant === 'solid' ? 'text-primary-foreground' : props.tone === 'neutral' ? 'text-foreground-strong' : 'text-primary')}>{props.label}</Text>
    </View>
    : <Button icon={props.icon} label={props.label} variant={props.variant} tone={props.tone ?? 'primary'} size="md" class="h-8 px-3" press={props.press} />}</>
}

// ── The pane ─────────────────────────────────────────────────────────────────

export function ContactPane() {
  const { contacts } = useWorkspace()
  const confirming = signal(false)
  const deleting = signal(false)
  effect(() => {
    contacts.activeId()
    confirming.set(false)
  })
  const active = () => contacts.active()
  const open = computed(() => active() !== null)
  const openId = computed(() => contacts.activeId())
  const narrow = () => windowSize().width <= 760
  async function destroy(id: number) {
    deleting.set(true)
    await contacts.remove(id)
    deleting.set(false)
    confirming.set(false)
  }
  return <Pane testID="contact-pane" class="flex-1 min-w-0">
    {open() ? <>
      <View class="flex-row items-center gap-1 min-h-12 px-3.5 py-2 border-b border-border bg-card">
        {narrow() ? <Button testID="contact-back" icon={ci.chevronLeft} label="Contacts" variant="ghost" tone="neutral" press={contacts.close} /> : <>
          <Icon src={ci.bookUser} size={13} />
          <Text class="ml-1.5 text-meta text-muted-foreground truncate">{active()!.addressBook}</Text>
        </>}
        <Spacer />
        <Button testID="edit-contact" icon={ci.pencil} label="Edit" variant="soft" size="sm" press={() => contacts.editor.set({ id: active()!.id })} />
        <Button testID="delete-contact" icon={ci.trash} variant="ghost" tone="error" size="sm" accessibilityLabel="Delete contact" press={() => confirming.set(true)} />
        <ConfirmModal open={confirming()} close={() => confirming.set(false)} busy={deleting()} title={`Delete ${displayName(active()!)}?`}
          confirmTestID="confirm-delete" label="Delete" confirm={() => void destroy(active()!.id)} />
        {narrow() ? null : <Button testID="close-contact" icon={ci.x} variant="ghost" tone="neutral" size="sm" accessibilityLabel="Close contact" press={contacts.close} />}
      </View>
      {/* Keyed by id: another person starts at the top of a fresh pane. */}
      {openId() ? <ContactBody /> : null}
    </> : <ContactsEmpty />}
  </Pane>
}

/** No one open: a few faces and how many people there are. */
function ContactsEmpty() {
  const { contacts } = useWorkspace()
  const count = () => contacts.all().length
  const books = () => contacts.bookList().length
  return <View testID="contact-empty" class="flex-1 items-center justify-center gap-2.5 p-8">
    <View class="flex-row mb-2.5">
      {contacts.all().slice(0, 5).map((contact, index) => <View style={{ marginLeft: -8, marginRight: -8, top: index % 2 === 0 ? -6 : 0 }}>
        <ContactAvatar name={displayName(contact)} size={48} border={3} class="border-card" />
      </View>)}
    </View>
    <Text class="text-title font-semibold text-foreground-strong text-center">{count() ? 'Pick someone to see their details' : 'Your address book'}</Text>
    <Text class="text-small leading-[1.6] text-muted-foreground text-center max-w-[300px]">{count()
      ? `${formatCount(count())} people across ${books()} address book${books() === 1 ? '' : 's'}.`
      : 'Synchronized with your address book. Add someone with New contact.'}</Text>
  </View>
}
