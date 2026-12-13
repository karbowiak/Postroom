// The contact editor, the reference's ContactDialog.vue: an identity block (photo, name, display
// name, company, title), then a section per kind of field with a type, a value editor, preferred and
// remove, and Add field for the rest. A new contact sends everything; an edit sends only what changed.
import { computed, effect, Picker, Scroll, signal, untracked, View, windowSize } from 'nsh'
import { Text } from '../../ui/text'
import { base64 } from '../../api/http'
import type { ImageAsset } from 'nsh/types'
import { composedName, fieldSpec, genderOptions, typeLabel } from '../../data/contacts'
import type { ContactDetail, FieldSection } from '../../data/contacts'
import { useWorkspace } from '../../state/workspace'
import { Button, Menu, Select, TextField } from '../../ui/controls'
import { Modal } from '../../ui/Modal'
import { Skeleton } from '../../ui/layout'
import { Icon, Spacer } from '../../ui/primitives'
import { tokenColor, isPhone, focusRing } from '../../ui/theme'
import {
  addFieldItems, buildContactDraft, contactFormProblem, CUSTOM_TAG, IDENTITY_FIELDS, makeContactForm, makeContactRow, NO_TAG, plainContactField,
} from './contactForm'
import type { ContactForm as Form, ContactRow as Row } from './contactForm'
import { ci, iconNamed } from './icons'
import { ContactAvatar, hueColor, tint } from './look'
import { lookClass } from '../../ui/look'

const sections: { id: FieldSection; title: string; icon: ImageAsset }[] = [
  { id: 'contact', title: 'Contact', icon: ci.contactRound },
  { id: 'address', title: 'Address', icon: ci.mapPin },
  { id: 'online', title: 'Online', icon: ci.globe },
  { id: 'dates', title: 'Dates', icon: ci.calendarHeart },
  { id: 'work', title: 'Work', icon: ci.building },
  { id: 'personal', title: 'Personal', icon: ci.userRound },
  { id: 'custom', title: 'Custom fields', icon: ci.textCursorInput },
  { id: 'notes', title: 'Notes', icon: ci.stickyNote },
]

/** One part of a structured value, as a text field. */
function Part(props: { row: Row; index: number; placeholder: string; label?: string; icon?: ImageAsset; class?: string; multiline?: boolean; testID?: string }) {
  return <TextField testID={props.testID} class={'bg-background-muted ' + (props.class ?? '')} icon={props.icon} placeholder={props.placeholder}
    accessibilityLabel={props.label ?? props.placeholder} multiline={props.multiline}
    value={props.row.value()[props.index] ?? ''} change={text => {
      const next = [...props.row.value()]
      next[props.index] = text
      props.row.value.set(next)
    }} />
}

function TagControl(props: { row: Row; section: FieldSection }) {
  const spec = () => fieldSpec(props.row.name)!
  const items = () => {
    const types = [...new Set([...(spec().types ?? []), ...props.row.types()])]
    return [{ label: 'No type', value: NO_TAG }, ...types.map(type => ({ label: typeLabel(type) || type, value: type })), { label: 'Custom label…', value: CUSTOM_TAG }]
  }
  const current = () => props.row.customLabel() ? CUSTOM_TAG : props.row.types()[0] || NO_TAG
  const showLabelInput = computed(() => props.section === 'custom' || props.row.customLabel())
  function setTag(value: string) {
    const target = props.row
    if (value === CUSTOM_TAG) {
      target.customLabel.set(true)
      target.label.set(target.label() || typeLabel(target.types()[0] || '') || 'Label')
      return
    }
    target.customLabel.set(false)
    target.label.set('')
    if (value === NO_TAG) { target.types.set([]); return }
    // Keep the companions of the first type (cell,voice becomes text,voice), just swap the main one.
    target.types.set([value, ...target.types().slice(1).filter(type => type !== value)])
  }
  return <>{showLabelInput()
    ? <TextField class="bg-background-muted h-8" placeholder="Label" accessibilityLabel="Label" value={props.row.label()} change={text => props.row.label.set(text)}
      trailing={spec().types ? <Button icon={ci.x} variant="link" tone="neutral" size="xs" accessibilityLabel="Use a type instead" press={() => setTag(props.row.types()[0] || NO_TAG)} /> : null} />
    : spec().types
      ? <Select class="h-8 bg-background-muted" label={`${spec().label} type`} value={current()} items={items()} change={setTag} />
      : <View class="flex-row items-center gap-1.5 min-h-8">
        <Icon src={iconNamed(spec().icon)} size={14} />
        <Text class="text-small text-muted-foreground">{spec().label}</Text>
      </View>}</>
}

function ValueEditor(props: { row: Row }) {
  const spec = () => fieldSpec(props.row.name)!
  const name = props.row.name
  if (name === 'adr') {
    return <View class="gap-1.5">
      <Part row={props.row} index={2} placeholder="Street" />
      <View class="flex-row gap-1.5"><Part class="flex-1" row={props.row} index={1} placeholder="Apartment, floor" label="Extended address" /><Part class="flex-1" row={props.row} index={0} placeholder="PO box" /></View>
      <View class="flex-row gap-1.5"><Part class="flex-1" row={props.row} index={5} placeholder="Postal code" /><Part class="flex-1" row={props.row} index={3} placeholder="City" /></View>
      <View class="flex-row gap-1.5"><Part class="flex-1" row={props.row} index={4} placeholder="Region" /><Part class="flex-1" row={props.row} index={6} placeholder="Country" /></View>
    </View>
  }
  if (name === 'gender') {
    return <View class="flex-row gap-2">
      <View class="flex-1"><Select class="bg-background-muted" label="Sex" placeholder="Sex" value={props.row.value()[0] || null} items={genderOptions}
        change={value => props.row.value.set([value, props.row.value()[1] ?? ''])} /></View>
      <Part class="flex-1" row={props.row} index={1} placeholder="Identity (optional)" label="Gender identity" />
    </View>
  }
  if (spec().shape === 'list') return <Part row={props.row} index={0} placeholder={name === 'categories' ? 'Add groups, separated by commas' : 'Add nicknames, separated by commas'} label={spec().label} />
  if (spec().input === 'textarea') return <Part row={props.row} index={0} placeholder="" label="Notes" multiline />
  if (spec().input === 'date') return <Part row={props.row} index={0} placeholder="YYYY-MM-DD, or --MM-DD without a year" label={spec().label} />
  return <Part testID={'field-' + name} row={props.row} index={0} placeholder={spec().placeholder ?? ''} label={props.row.label() || spec().label} />
}

function FieldRow(props: { row: Row; section: FieldSection; narrow: boolean; remove: () => void }) {
  const spec = () => fieldSpec(props.row.name)!
  const tools = () => <View class="flex-row gap-0.5">
    {spec().multiple && props.section !== 'custom'
      ? <Button icon={ci.star} variant="ghost" tone="neutral" size="sm" selected={props.row.pref()}
        accessibilityLabel={props.row.pref() ? 'Preferred' : 'Make preferred'} class={props.row.pref() ? 'bg-c-yellow/12' : ''}
        press={() => props.row.pref.set(!props.row.pref())} />
      : null}
    <Button icon={ci.trash} variant="ghost" tone="neutral" size="sm" accessibilityLabel={`Remove ${spec().label}`} press={props.remove} />
  </View>
  return <>{props.narrow
    ? <View class="gap-1.5">
      <TagControl row={props.row} section={props.section} />
      <View class="flex-row items-start gap-2"><View class="flex-1 min-w-0"><ValueEditor row={props.row} /></View>{tools()}</View>
    </View>
    : <View class="flex-row items-start gap-2">
      <View style={{ width: 150 }}><TagControl row={props.row} section={props.section} /></View>
      <View class="flex-1 min-w-0"><ValueEditor row={props.row} /></View>
      {tools()}
    </View>}</>
}

function Editor(props: { form: Form; problem: () => string; submit: () => void }) {
  const { toasts, contacts } = useWorkspace()
  const form = props.form
  const find = (name: string) => form.rows().find(item => item.name === name)!
  const composed = () => composedName(form.rows().map(plainContactField))
  const shownName = () => (form.autoName() ? composed() : form.displayName()) || 'New contact'
  const narrow = () => windowSize().width < 680
  const several = () => (contacts.books.data() ?? []).length > 1
  const hasPhoto = () => form.photo() === undefined ? !!form.card?.hasPhoto : !!form.photo()
  /** The system's photo picker; the picture goes up as a data: URL with the save (the contract's `photo`). */
  async function pickPhoto() {
    try {
      const [picked] = await Picker.pickImages({ maxDimension: 512, quality: 0.85 })
      if (!picked) return
      form.photo.set(`data:${picked.file.type || 'image/jpeg'};base64,${base64(new Uint8Array(await picked.file.arrayBuffer()))}`)
    } catch {
      toasts.notify({ title: 'Could not use that picture', tone: 'error' })
    }
  }
  const inSection = (section: FieldSection) => form.rows().filter(item => !IDENTITY_FIELDS.has(item.name) && fieldSpec(item.name)?.section === section)
  const shown = () => sections.map(section => ({ ...section, rows: inSection(section.id) })).filter(section => section.rows.length)
  const remove = (target: Row) => form.rows.set(form.rows().filter(item => item !== target))

  return <View class="gap-3.5">
    <View class={(narrow() ? 'items-center gap-4' : 'flex-row items-start gap-[22px]') + ' pt-1 pb-[18px] border-b border-border'}>
      <View class="items-center gap-1.5">
      <View class={focusRing} role="button" focusable testID="contact-photo-pick" accessibilityLabel={hasPhoto() ? 'Change photo' : 'Add photo'} onPress={() => void pickPhoto()}>
        <ContactAvatar name={shownName()} photo={form.photo() === undefined ? form.card : null} src={form.photo() ?? undefined}
          size={96} radius={32} shadow={`0 12px 24px -14px ${hueColor(shownName(), 30, 0.1, 0.8)}`} />
        <View class="absolute left-0 right-0 bottom-0 h-[30px] items-center justify-center rounded-b-[32px] bg-black/45 opacity-0 hover:opacity-100">
          <Icon src={ci.camera} size={15} color="#ffffff" />
        </View>
      </View>
      {hasPhoto() ? <Button testID="contact-photo-remove" label="Remove photo" variant="link" tone="neutral" size="xs"
        press={() => form.photo.set(form.card?.hasPhoto ? null : undefined)} /> : null}
      </View>
      <View class={'gap-2 min-w-0 ' + (narrow() ? 'w-full' : 'flex-1')}>
        <View class="flex-row gap-2">
          <Part testID="first-name" class="flex-1" row={find('n')} index={1} placeholder="First name" />
          <Part testID="last-name" class="flex-1" row={find('n')} index={0} placeholder="Last name" />
        </View>
        {form.moreName() ? <View class="flex-row gap-2">
          <View style={{ flex: 1 }}><Part row={find('n')} index={3} placeholder="Prefix" /></View>
          <View style={{ flex: 2 }}><Part row={find('n')} index={2} placeholder="Middle names" /></View>
          <View style={{ flex: 1 }}><Part row={find('n')} index={4} placeholder="Suffix" /></View>
        </View> : null}
        <TextField testID="display-name" class="bg-background-muted" icon={ci.idCard} placeholder="Display name" accessibilityLabel="Display name"
          value={form.autoName() ? composed() : form.displayName()}
          change={text => { form.displayName.set(text); form.autoName.set(!text.trim()) }}
          trailing={<Text class="px-1.5 text-label text-muted-foreground">{form.autoName() ? 'from name' : 'custom'}</Text>} />
        <View class="flex-row gap-2">
          <Part testID="company" class="flex-1" row={find('org')} index={0} placeholder="Company" icon={ci.building} />
          <Part class="flex-1" row={find('org')} index={1} placeholder="Department" />
        </View>
        <Part testID="job-title" row={find('title')} index={0} placeholder="Job title" icon={ci.briefcase} />
        <View class="flex-row flex-wrap items-center justify-between gap-2">
          <Button variant="link" tone="neutral" size="xs" icon={form.moreName() ? ci.chevronUp : ci.chevronDown}
            label={form.moreName() ? 'Fewer name fields' : 'Prefix, middle name, suffix'} press={() => form.moreName.set(!form.moreName())} />
          {several() ? <View class="flex-row items-center gap-2">
            <Icon src={ci.bookUser} size={14} />
            <Select label="Address book" value={String(form.book())} change={value => form.book.set(Number(value))}
              items={(contacts.books.data() ?? []).map(book => ({
                value: String(book.id),
                label: book.writable ? book.name : `${book.name} (read-only)`,
                disabled: !book.writable,
              }))} />
          </View> : null}
        </View>
      </View>
    </View>

    {shown().map(section => <View testID={'editor-' + section.id} class="gap-2 pt-1 pb-3.5 border-b border-border">
      <View class="flex-row items-center gap-2">
        <Icon src={section.icon} size={13} color={tint.heading(shownName())} />
        <Text class="text-label font-semibold uppercase tracking-[0.07em] text-muted-foreground">{section.title}</Text>
      </View>
      {section.rows.map(item => <FieldRow row={item} section={section.id} narrow={narrow()} remove={() => remove(item)} />)}
    </View>)}

    <View class="flex-row items-start gap-2">
      <View class="mt-0.5"><Icon src={ci.info} size={14} /></View>
      <Text class="flex-1 text-meta leading-[1.5] text-muted-foreground">
        {'Use '}<Text class="font-semibold text-foreground-strong">Add field</Text>{' for addresses, birthdays, websites, social profiles, related people, groups and your own custom fields. Fields this editor does not show are kept as they are.'}
      </Text>
    </View>
    {props.problem() && shownName() !== 'New contact'
      ? <Text testID="contact-problem" role="alert" class="text-small text-c-red">{props.problem()}</Text> : null}
  </View>
}

export function ContactDialog() {
  const { contacts, queries, api, navigate } = useWorkspace()
  const target = () => contacts.editor()
  const editId = () => target()?.id ?? null
  const cardQuery = queries.query(() => editId() === null ? false : ['contacts', 'card', editId()],
    key => api.get('/api/contacts/{id}', { params: { id: key[2] as number } }))
  const card = () => {
    const detail = cardQuery.data()
    return editId() !== null && detail?.id === editId() ? detail : null
  }
  const preferredBook = () => {
    const list = (contacts.books.data() ?? []).filter(book => book.writable)
    return contacts.bookList().find(book => book.id === contacts.book() && book.writable)?.id ?? list[0]?.id ?? 0
  }
  const form = signal<Form | null>(null)
  const busy = signal(false)
  effect(() => {
    const current = target()
    const detail = card()
    untracked(() => {
      if (!current) { if (form()) form.set(null); return }
      const existing = form()
      if (existing && existing.forId === current.id) return
      if (current.id === null) form.set(makeContactForm(null, null, preferredBook()))
      else if (detail) form.set(makeContactForm(detail, current.id, detail.addressBookId))
    })
  })
  const isNew = () => editId() === null
  const close = () => { if (!busy()) contacts.editor.set(null) }

  const problem = computed(() => contactFormProblem(form(), isNew()))

  async function submit() {
    const current = form()
    if (!current || problem() || busy()) return
    const body = buildContactDraft(current)
    if (current.card && !Object.keys(body).length) { contacts.editor.set(null); return }
    busy.set(true)
    const saved = await contacts.save(body, current.forId ?? undefined)
    busy.set(false)
    if (!saved) return
    contacts.editor.set(null)
    // A new contact opens; one moved to another address book may have a new id there.
    if (current.forId === null || saved.id !== contacts.activeId()) navigate({ view: 'contacts', entityId: String(saved.id) })
  }

  function add(name: string) {
    const current = form()
    if (!current) return
    const spec = fieldSpec(name)!
    current.rows.set([...current.rows(), makeContactRow({ name, types: spec.types?.[0] && name !== 'related' ? [spec.types[0]] : [] })])
  }
  const addItems = () => addFieldItems(form(), sections.map(section => section.id))

  return <Modal full testID="contact-dialog" open={target() !== null} close={close} title={isNew() ? 'New contact' : 'Edit contact'}
    width={Math.min(820, windowSize().width - 24)}
    footer={<>
      <Menu testID="add-field" label="Add field" items={addItems()} select={add}>
        <View class={lookClass("flex-row items-center gap-1.5 min-h-8 px-2.5 rounded-control hover:bg-hover")}>
          <Icon src={ci.plus} size={16} color={tokenColor('foreground-strong')} />
          <Text class="text-small font-medium text-foreground-strong">Add field</Text>
        </View>
      </Menu>
      <Spacer />
      <Button variant="ghost" tone="neutral" label="Cancel" disabled={busy()} press={close} />
      <Button testID="save-contact" icon={ci.check} label={isNew() ? 'Create' : 'Save'} loading={busy()} disabled={!!problem()} press={() => void submit()} />
    </>}>
    <Scroll style={isPhone() ? undefined : { maxHeight: Math.max(240, windowSize().height - 260) }}>
      <View class="pr-1">{form() ? <Editor form={form()!} problem={problem} submit={() => void submit()} /> : <Skeleton rows={4} />}</View>
    </Scroll>
  </Modal>
}
