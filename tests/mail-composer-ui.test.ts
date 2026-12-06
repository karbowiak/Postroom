// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import * as vue from 'vue'
import MailComposer from '../app/components/MailComposer.vue'

const Modal = vue.defineComponent({
  props: ['open', 'content'],
  emits: ['update:open'],
  setup(props, { slots, emit }) {
    return () =>
      props.open
        ? vue.h('div', { role: 'dialog' }, [
            slots.title?.(),
            slots.actions?.(),
            vue.h('button', { onClick: () => emit('update:open', false) }, 'Close composer'),
            slots.body?.(),
            slots.footer?.(),
          ])
        : null
  },
})
const Button = vue.defineComponent({
  props: ['loading', 'disabled'],
  setup(props, { attrs, slots }) {
    return () => vue.h('button', { ...attrs, disabled: props.loading || props.disabled }, slots.default?.())
  },
})
const Input = vue.defineComponent({
  props: ['modelValue', 'disabled'],
  emits: ['update:modelValue'],
  setup(props, { attrs, emit }) {
    return () =>
      vue.h('input', {
        ...attrs,
        value: props.modelValue,
        disabled: props.disabled,
        onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLInputElement).value),
      })
  },
})
const Area = vue.defineComponent({
  props: ['modelValue', 'disabled'],
  emits: ['update:modelValue'],
  setup(props, { emit }) {
    return () =>
      vue.h('textarea', {
        value: props.modelValue,
        disabled: props.disabled,
        onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLTextAreaElement).value),
      })
  },
})
const Field = vue.defineComponent({
  props: ['label'],
  setup(props, { slots }) {
    return () => vue.h('label', [props.label, slots.default?.()])
  },
})
let wrapper: VueWrapper<InstanceType<typeof MailComposer>> | undefined
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  vi.unstubAllGlobals()
})
function composer(fetcher: ReturnType<typeof vi.fn>, props: Record<string, unknown> = {}) {
  for (const name of [
    'ref',
    'reactive',
    'computed',
    'watch',
    'onMounted',
    'onBeforeUnmount',
    'useTemplateRef',
  ] as const) {
    vi.stubGlobal(name, vue[name])
  }
  vi.stubGlobal('useToast', () => ({ add: vi.fn() }))
  vi.stubGlobal('$fetch', fetcher)
  wrapper = mount(MailComposer, {
    attachTo: document.body,
    props: { open: true, draftId: '11111111-1111-4111-a111-111111111111', ...props },
    global: {
      stubs: {
        PostroomModal: Modal,
        UButton: Button,
        UInput: Input,
        MailRecipients: Input,
        UTextarea: Area,
        UFormField: Field,
        UIcon: true,
        USelect: {
          props: ['modelValue', 'items', 'disabled'],
          emits: ['update:modelValue'],
          template:
            '<select :disabled="disabled" aria-label="Send from" :value="modelValue" @change="$emit(\'update:modelValue\', Number($event.target.value))"><option v-for="item in items" :key="item.value" :value="item.value">{{ item.label }}</option></select>',
        },
        UAlert: { props: ['description'], template: '<div role="alert">{{description}}</div>' },
      },
    },
  })
  return wrapper
}
const draft = {
  id: '11111111-1111-4111-a111-111111111111',
  revision: 1,
  to: ['friend@example.test'],
  cc: [],
  bcc: [],
  subject: 'Draft fixture',
  text: 'Initial',
  attachmentIds: [],
  attachments: [],
  references: [],
  state: 'draft',
  error: null,
}
function field(label: string) {
  const fieldLabel = wrapper!.findAll('label').find(node => node.text().startsWith(label))!
  return wrapper!.get(`#${fieldLabel.attributes('for')}`)
}
function button(label: string) {
  return wrapper!.findAll('button').find(node => node.text() === label)!
}
describe('Composer editing', () => {
  it('keeps focus inside while a slow draft loads, then focuses its writing surface', async () => {
    let release!: (value: typeof draft) => void
    const fetcher = vi.fn(
      () =>
        new Promise<typeof draft>(resolve => {
          release = resolve
        }),
    )
    composer(fetcher)
    await vue.nextTick()
    const event = new Event('openAutoFocus', { cancelable: true })
    wrapper!.findComponent(Modal).props('content').onOpenAutoFocus(event)
    expect(event.defaultPrevented).toBe(true)
    expect(document.activeElement?.id).toBe('compose-heading')
    release({ ...draft })
    await flushPromises()
    expect(document.activeElement?.id).toBe('compose-body')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('serializes edits made during a save and sends only after the newest revision is saved', async () => {
    let release: ((value: unknown) => void) | undefined
    const bodies: { subject?: string; revision?: number }[] = []
    const fetcher = vi.fn(
      async (_url: string, options?: { method?: string; body?: { subject?: string; revision?: number } }) => {
        if (options?.method === 'PUT') {
          bodies.push({ ...options.body })
          if (bodies.length === 1) {
            return new Promise(resolve => {
              release = resolve
            })
          }
          return { ...draft, ...options.body, revision: 3 }
        }
        if (options?.method === 'POST') return { ...draft, state: 'queued' }
        return { ...draft }
      },
    )
    composer(fetcher)
    await flushPromises()
    await field('Subject').setValue('First edit')
    const sending = button('Send').trigger('click')
    await flushPromises()
    expect(bodies).toHaveLength(1)
    await field('Subject').setValue('Newer edit')
    release!({ ...draft, revision: 2 })
    await sending
    await flushPromises()
    expect(bodies.map(body => [body.subject, body.revision])).toEqual([
      ['First edit', 1],
      ['Newer edit', 2],
    ])
    const send = fetcher.mock.calls.find(([_url, options]) => options?.method === 'POST')
    expect(send?.[1]?.body).toEqual({ revision: 3 })
    expect(wrapper!.emitted('update:open')).toEqual([[false]])
  })
  it('keeps failed or conflicting edits open and never sends them', async () => {
    const fetcher = vi.fn(async (_url: string, options?: { method?: string; body?: unknown }) => {
      if (options?.method === 'PUT') throw { data: { message: 'Draft changed in another tab.' } }
      return { ...draft }
    })
    composer(fetcher)
    await flushPromises()
    await field('Subject').setValue('Unsaved edit')
    await button('Send').trigger('click')
    await flushPromises()
    expect(fetcher.mock.calls.some(([_url, options]) => options?.method === 'POST')).toBe(false)
    expect(wrapper!.emitted('update:open')).toBeUndefined()
    expect(wrapper!.text()).toContain('Draft changed in another tab.')
    expect((field('Subject').element as HTMLInputElement).value).toBe('Unsaved edit')
  })
  it('saves pending edits, then sends the draft from the chosen account', async () => {
    const accounts = [
      { id: 1, label: 'Work', email: 'me@work.test' },
      { id: 2, label: 'me@home.test', email: 'me@home.test' },
    ]
    const calls: [string, unknown][] = []
    const fetcher = vi.fn(async (url: string, options?: { method?: string; body?: { revision: number } }) => {
      calls.push([`${options?.method || 'GET'} ${url}`, options?.body])
      if (url.endsWith('/account')) {
        return { ...draft, revision: options!.body!.revision + 1, mailAccountId: 2 }
      }
      if (options?.method === 'PUT') return { ...draft, revision: options.body!.revision + 1 }
      return { ...draft, mailAccountId: 1 }
    })
    composer(fetcher, { accounts })
    await flushPromises()
    const from = wrapper!.get('select[aria-label="Send from"]')
    expect(from.findAll('option').map(option => option.text())).toEqual([
      'Work <me@work.test>',
      'me@home.test',
    ])
    expect((from.element as HTMLSelectElement).value).toBe('1')
    await field('Subject').setValue('Changed before switching')
    await from.setValue('2')
    await flushPromises()
    const writes = calls.filter(([call]) => call.startsWith('PUT'))
    expect(writes.map(([call]) => call)).toEqual([
      'PUT /api/mail/drafts/11111111-1111-4111-a111-111111111111',
      'PUT /api/mail/drafts/11111111-1111-4111-a111-111111111111/account',
    ])
    expect(writes[1]![1]).toEqual({ mailAccountId: 2, revision: 2 })
    expect((wrapper!.get('select[aria-label="Send from"]').element as HTMLSelectElement).value).toBe('2')
  })
  it('does not send when a draft is simply opened and closed', async () => {
    const fetcher = vi.fn(async () => ({ ...draft }))
    composer(fetcher)
    await flushPromises()
    await button('Close composer').trigger('click')
    await flushPromises()
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(wrapper!.emitted('update:open')).toEqual([[false]])
  })
  it('opens before creation returns and preserves text typed while waiting', async () => {
    let release!: (value: unknown) => void
    const fetcher = vi.fn(
      async (_url: string, options?: { method?: string; body?: { subject?: string } }) => {
        if (options?.method === 'POST') {
          return new Promise(resolve => {
            release = resolve
          })
        }
        if (options?.method === 'PUT') return { ...draft, ...options.body, revision: 2 }
        return { ...draft }
      },
    )
    composer(fetcher, { open: false, draftId: null })
    const creating = wrapper!.vm.create('new')
    await wrapper!.setProps({ open: true })
    expect(wrapper!.find('[role=dialog]').exists()).toBe(true)
    await field('Subject').setValue('Typed before the server replied')
    release({ ...draft, subject: '', to: [], text: '' })
    await creating
    await flushPromises()
    expect((field('Subject').element as HTMLInputElement).value).toBe('Typed before the server replied')
    await button('Close composer').trigger('click')
    await flushPromises()
    expect(fetcher.mock.calls.find(([_url, options]) => options?.method === 'PUT')?.[1]?.body?.subject).toBe(
      'Typed before the server replied',
    )
    expect(fetcher.mock.calls.filter(([_url, options]) => !options)).toHaveLength(0)
  })
})
