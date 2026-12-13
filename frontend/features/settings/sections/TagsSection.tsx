// Tags & bundles, ported from the reference's TagSettings.vue and useTagPriority: the tags in
// priority order with their Group in inbox switch, reordering that saves at once, an editor for
// new and existing tags, the tag library and the server mirroring state. Tags live under the
// ['tags'] query Mail reads, so every write shows in Mail's bundle bar and tag menus.
import { computed, signal, View } from 'nsh'
import { Text } from '../../../ui/text'
import type { TagDefinition } from '../../../api/types'
import { errorMessage, isStatus } from '../../../api/errors'
import { useWorkspace } from '../../../state/workspace'
import { Alert, Button, Field, Switch, TextField } from '../../../ui/controls'
import { ConfirmModal } from '../../../ui/Modal'
import { Icon } from '../../../ui/primitives'
import { isPhone, tagTone, tokenColor, focusRing } from '../../../ui/theme'
import { si } from '../icons'
import { AutosaveStatus, LoadError, Note, useAutosave, useSettingsAction } from '../kit'
import { tagColors, tagIcon, tagLibrary } from './tag-library'
import type { TagColor, TagPreset } from './tag-library'
import { formatCount } from '../../../data/format'
import { lookClass } from '../../../ui/look'
import { tip } from '../../../ui/tooltip'

type Draft = { name: string; color: TagColor; description: string; bundle: boolean }
type Priority = { order: number[]; bundles: Record<number, boolean> }


/** The list with one item moved, as a new array. */
export function moveItem<T>(list: readonly T[], from: number, to: number) {
  const next = [...list]
  const [item] = next.splice(from, 1)
  if (item !== undefined) next.splice(Math.max(0, Math.min(to, next.length)), 0, item)
  return next
}

/** The reference's `.mail-tag`: the tag's color as soft fill and ink, with its icon. */
export function TagChip(props: { name: string; color: string; icon?: boolean; class?: string }) {
  const tone = () => tagTone(props.color)
  return <View class={`flex-row items-center gap-1 self-start rounded-[6px] px-1.5 py-0.5 bg-${tone()}/12 max-w-[150px] ` + (props.class ?? '')}>
    {props.icon ? <Icon src={tagIcon(props.name)} size={13} color={tokenColor(tone())} /> : null}
    <Text class={`text-meta font-medium text-${tone()} truncate`}>{props.name}</Text>
  </View>
}

const label = (value: string) => value[0]!.toUpperCase() + value.slice(1)
const empty = (): Draft => ({ name: '', color: 'emerald', description: '', bundle: true })

export function TagsSection() {
  const { api, queries, toasts } = useWorkspace()
  const tags = useWorkspace().shared.tags()
  // Usage per tag and the server's own keywords; Mail's sidebar shares the key.
  const summary = queries.query(() => ['tags', 'summary'], () => api.get('/api/tags/summary'))
  const usage = (id: number) => summary.data()?.tags.find(tag => tag.id === id)
  const mirroring = queries.query(() => ['settings', 'mail', 'mirroring'], () => api.get('/api/tags/mirroring'))
  const accounts = useWorkspace().shared.accounts()
  /** Mail shows tags in its bundle bar, menus and on messages: reload all of them. */
  const refresh = async () => {
    await Promise.all([queries.invalidate(['tags']), queries.invalidate(['mail'])])
  }

  // ── Priority and Group in inbox: each change saves at once against the order the server sent.
  const conflict = signal('')
  const announcement = signal('')
  const source = computed<Priority | null>(() => {
    const list = tags.data()
    return list ? { order: list.map(tag => tag.id), bundles: Object.fromEntries(list.map(tag => [tag.id, tag.bundle])) } : null
  })
  async function savePriority(value: Priority) {
    const current = tags.data() ?? []
    conflict.set('')
    for (const tag of current) {
      const bundle = value.bundles[tag.id]
      if (bundle === undefined || bundle === tag.bundle) continue
      const { name, color, description } = tag
      await api.put('/api/tags/{id}', { params: { id: tag.id }, body: { name, color, description, bundle } })
    }
    const previousOrder = current.map(tag => tag.id)
    if (previousOrder.join() !== value.order.join()) {
      try {
        const saved = await api.put('/api/tags/order', { body: { previousOrder, order: value.order } })
        queries.setData<TagDefinition[]>(['tags'], () => saved.tags)
      } catch (error) {
        if (isStatus(error, 409)) {
          conflict.set('The tag order changed in another window. The list now shows the latest order.')
        }
        void refresh()
        throw error
      }
    }
    await refresh()
    return undefined
  }
  const priority = useAutosave(source, { save: savePriority, fallback: 'Could not save the tag order.' })
  const rows = computed(() => {
    const byId = new Map((tags.data() ?? []).map(tag => [tag.id, tag]))
    const draft = priority.draft()
    if (!draft) return tags.data() ?? []
    return draft.order.map(id => byId.get(id)).filter((tag): tag is TagDefinition => !!tag)
      .map(tag => ({ ...tag, bundle: draft.bundles[tag.id] ?? tag.bundle }))
  })
  function moveTo(from: number, to: number) {
    const order = priority.draft()?.order ?? []
    if (from === to || order[from] === undefined || to < 0 || to >= order.length) return
    const moved = rows()[from]
    priority.change({ order: moveItem(order, from, to) })
    announcement.set(`${moved?.name} moved to position ${to + 1} of ${order.length}`)
  }
  const setBundle = (id: number, bundle: boolean) => priority.change({ bundles: { ...priority.draft()!.bundles, [id]: bundle } })

  // ── The editor.
  const { busy, error, act } = useSettingsAction()
  const editId = signal<number | null>(null)
  const open = signal(false)
  const draft = signal<Draft>(empty())
  const removing = signal(false)
  function edit(tag?: TagDefinition) {
    editId.set(tag?.id ?? null)
    draft.set(tag ? { name: tag.name, color: tag.color, description: tag.description, bundle: tag.bundle } : empty())
    open.set(true)
    error.set('')
  }
  const patch = (changes: Partial<Draft>) => draft.set({ ...draft(), ...changes })
  const save = () => act('save', async () => {
    const id = editId()
    if (id) await api.put('/api/tags/{id}', { params: { id }, body: draft() })
    else await api.post('/api/tags', { body: draft() })
    open.set(false)
    await refresh()
  }, 'Could not save this tag. Try again.')
  const remove = () => {
    const id = editId()
    removing.set(false)
    if (!id) return
    const name = draft().name
    return act('remove', async () => {
      await api.delete('/api/tags/{id}', { params: { id } })
      open.set(false)
      await refresh()
      toasts.notify({ title: `${name} deleted`, tone: 'success' })
    }, 'Could not delete this tag. Try again.')
  }

  // ── The tag library: presets whose name is not taken yet.
  const adding = signal<string | null>(null)
  const available = computed(() => {
    const taken = new Set((tags.data() ?? []).map(tag => tag.name.toLowerCase()))
    return tagLibrary.filter(preset => !taken.has(preset.name.toLowerCase()))
  })
  async function addPresets(presets: TagPreset[]) {
    adding.set(presets.length === 1 ? presets[0]!.name : 'all')
    error.set('')
    let added = 0
    try {
      for (const { name, color, description, bundle } of presets) {
        await api.post('/api/tags', { body: { name, color, description, bundle } })
        added++
      }
    } catch (cause) {
      error.set(errorMessage(cause, 'Could not add every tag.'))
    } finally {
      adding.set(null)
      if (added) {
        toasts.notify({ title: added === 1 ? `${presets[0]!.name} added` : `${added} tags added`, tone: 'success' })
        await refresh()
      }
    }
  }

  // ── Server mirroring, summed over the mail accounts.
  const mirror = useSettingsAction(() => mirroring.refetch())
  const pending = () => (mirroring.data() ?? []).reduce((sum, item) => sum + item.pending + item.uncertain, 0)
  const failed = () => (mirroring.data() ?? []).reduce((sum, item) => sum + item.failed, 0)
  const problems = () => (mirroring.data() ?? []).filter(item => item.latestProblem).map(item => ({
    name: accounts.data()?.find(account => account.id === item.mailAccountId)?.label ?? `Account ${item.mailAccountId}`,
    error: problemText[item.latestProblem!] ?? item.latestProblem!,
  }))

  return <View testID="settings-section-tags" class="gap-2">
    <View class={'px-1 gap-3 ' + (isPhone() ? '' : 'flex-row items-center')}>
      <Text class="flex-1 text-small text-muted-foreground leading-[1.6] max-w-[620px]">
        Tag descriptions guide the classifier, so say what belongs and what does not. Higher tags win: a message with several tags joins the bundle of the highest one that groups in the inbox.
      </Text>
      {priority.state() === 'idle' ? null : <AutosaveStatus autosave={priority} />}
      <Button testID="tag-new" label="New tag" icon={si.plus} variant="soft" class="self-start" press={() => edit()} />
    </View>
    <View class={lookClass("rounded-card border border-border bg-card p-4 gap-3")}>
      {conflict() ? <Alert tone="warning" icon={si['refresh-cw']} title={conflict()} /> : null}
      {tags.error() && !tags.data() ? <LoadError error={tags.error()} retry={() => void tags.refetch()} title="Could not load your tags" /> : null}
      <View accessibilityLabel="Tag priority, highest first">
        {rows().map((tag, index) => <View testID={'tag-row-' + tag.name} class={'flex-row items-center gap-3 min-h-[52px] border-b border-border ' + (isPhone() ? 'gap-2 py-1.5' : '')}>
          <View class={isPhone() ? 'flex-1 min-w-0' : 'w-[140px]'}><TagChip name={tag.name} color={tag.color} icon /></View>
          {isPhone() ? null : <Text class="flex-1 min-w-0 text-meta text-muted-foreground truncate">{tag.description || 'No description: the classifier only sees the name.'}</Text>}
          {usage(tag.id) ? <Text testID={'tag-usage-' + tag.name} class="text-meta text-muted-foreground tabular-nums whitespace-nowrap">
            {`${formatCount(usage(tag.id)!.count)} tagged` + (usage(tag.id)!.suggestions ? ` · ${formatCount(usage(tag.id)!.suggestions)} suggested` : '')}
          </Text> : null}
          <View class="flex-row items-center gap-2">
            <Switch testID={'tag-bundle-' + tag.name} checked={tag.bundle} label={`Group ${tag.name} in inbox`} change={value => setBundle(tag.id, value)} />
            {isPhone() ? null : <Text class="text-small text-foreground">Group in inbox</Text>}
          </View>
          <View class="flex-row items-center gap-0.5">
            <Button icon={si['arrow-up']} variant="ghost" tone="neutral" size="sm" accessibilityLabel={`Move ${tag.name} up`} disabled={index === 0} press={() => moveTo(index, index - 1)} />
            <Button icon={si['arrow-down']} variant="ghost" tone="neutral" size="sm" accessibilityLabel={`Move ${tag.name} down`} disabled={index === rows().length - 1} press={() => moveTo(index, index + 1)} />
            <Button label="Edit" variant="ghost" tone="neutral" size="sm" accessibilityLabel={`Edit ${tag.name}`} press={() => edit(tags.data()?.find(item => item.id === tag.id))} />
          </View>
        </View>)}
      </View>
      <Text accessibilityLiveRegion="polite" class="absolute w-px h-px opacity-0">{announcement()}</Text>

      {open() ? <View testID="tag-editor" class="gap-4 py-6 border-b border-border">
        <Text class="text-body font-semibold text-foreground-strong">{editId() ? 'Edit tag' : 'New tag'}</Text>
        <Field label="Name">
          <TextField testID="tag-name" accessibilityLabel="Name" value={draft().name} change={name => patch({ name: name.slice(0, 40) })} submit={() => void save()} />
        </Field>
        <Field label="Color">
          <View role="radiogroup" accessibilityLabel="Tag color" class="flex-row flex-wrap items-center gap-1.5">
            {tagColors.map(color => <View role="radio" focusable accessibilityLabel={label(color)} tooltip={tip(label(color))}
              accessibilityState={{ checked: draft().color === color, selected: draft().color === color }} onPress={() => patch({ color })}
              class={focusRing + ' ' + ('w-6 h-6 rounded-full border-2 items-center justify-center ' + (draft().color === color ? `border-${tagTone(color)}` : 'border-transparent'))}>
              <View class={`w-4 h-4 rounded-full bg-${tagTone(color)}`} />
            </View>)}
            <TagChip name={draft().name || 'Preview'} color={draft().color} class="ml-2" />
          </View>
        </Field>
        <Field label="When to use this tag">
          <TextField multiline testID="tag-description" accessibilityLabel="When to use this tag" value={draft().description}
            placeholder="Describe which messages belong here, and which look similar but do not."
            change={description => patch({ description: description.slice(0, 500) })} />
        </Field>
        <View class="flex-row items-center gap-2">
          <Switch testID="tag-editor-bundle" checked={draft().bundle} label="Group in inbox" change={bundle => patch({ bundle })} />
          <Text class="text-small font-medium text-foreground-strong">Group in inbox</Text>
        </View>
        <View class="flex-row flex-wrap gap-2">
          <Button testID="tag-save" label="Save tag" loading={busy() === 'save'} press={() => void save()} />
          <Button label="Cancel" variant="ghost" tone="neutral" press={() => open.set(false)} />
          {editId() ? <Button testID="tag-delete" label="Delete tag" icon={si['trash-2']} variant="ghost" tone="error" class="ml-auto"
            loading={busy() === 'remove'} press={() => removing.set(true)} /> : null}
        </View>
      </View> : null}
      {error() ? <Alert testID="tag-error" tone="error" title={error()} /> : null}

      {available().length ? <View testID="tag-library" accessibilityLabel="Tag library" class="gap-3.5 py-6 mb-4 border-b border-border">
        <View class="flex-row flex-wrap items-start gap-3">
          <View class="flex-1 min-w-[260px] gap-1">
            <Text class="text-body font-semibold text-foreground-strong">Tag library</Text>
            <Note>Ready-made tags with descriptions written for the classifier. Every tag adds one question per message for decision models (at most 64) and a little to chat prompts, and changing tags restarts queued classification.</Note>
          </View>
          <Button label={`Add all ${available().length}`} icon={si['list-plus']} variant="soft" tone="neutral"
            loading={adding() === 'all'} disabled={!!adding()} press={() => void addPresets(available())} />
        </View>
        <View class="flex-row flex-wrap gap-2.5">
          {available().map(preset => <View testID={'preset-' + preset.name}
            class={lookClass("flex-row items-start gap-2.5 p-3 rounded-card border border-border bg-muted/60 grow basis-[240px] min-w-[240px]")}>
            <View class={lookClass(`w-[30px] h-[30px] rounded-control items-center justify-center bg-${tagTone(preset.color)}/14`)}>
              <Icon src={si[preset.icon]} size={16} color={tokenColor(tagTone(preset.color))} />
            </View>
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class={`text-small font-semibold text-${tagTone(preset.color)}`}>{preset.name}</Text>
              <Text class="text-meta text-muted-foreground leading-[1.45]">{preset.description}</Text>
            </View>
            <Button icon={si.plus} size="xs" variant="ghost" tone="neutral" accessibilityLabel={`Add ${preset.name}`}
              loading={adding() === preset.name} disabled={!!adding()} press={() => void addPresets([preset])} />
          </View>)}
        </View>
      </View> : null}

      <Text class="text-body font-semibold text-foreground-strong">Server mirroring</Text>
      <Note>{`${pending()} pending · ${failed()} failed. Tags are copied to your mail server as IMAP keywords; keyword names stay stable when you rename a tag.`}</Note>
      {failed() ? <Button label="Retry failed tags" variant="soft" tone="neutral" class="self-start" loading={mirror.busy() === 'retry'}
        press={() => void mirror.act('retry', () => api.post('/api/tags/mirroring/retry'), 'Could not retry tag mirroring.')} /> : null}
      {mirror.error() ? <Text class="text-small text-c-red">{mirror.error()}</Text> : null}
      {problems().map(item => <Text class="text-small text-c-red">{`${item.name}: ${item.error}`}</Text>)}
      <Text class="text-body font-semibold text-foreground-strong">Server keywords</Text>
      <Note>Raw IMAP keywords are shown as supplied by your server. Local tags are stored independently.</Note>
      {summary.data() ? <View testID="server-keywords" class="flex-row flex-wrap gap-2 mt-1.5">
        {summary.data()!.serverKeywords.map(item => <View testID={'server-keyword-' + item.keyword}
          class="flex-row items-center gap-1 max-w-[150px] px-1.5 py-0.5 rounded-[6px] bg-muted border border-border">
          <Text class="text-label font-medium text-muted-foreground truncate shrink">{item.keyword}</Text>
          <Text class="text-label text-muted-foreground opacity-70 tabular-nums">{formatCount(item.count)}</Text>
        </View>)}
        {summary.data()!.serverKeywords.length ? null : <Text class="text-small text-muted-foreground">No custom keywords in the current index.</Text>}
      </View> : null}
    </View>

    <ConfirmModal open={removing()} close={() => removing.set(false)} title="Delete this tag?" testID="tag-delete-dialog"
      description="The tag leaves the classifier and Mail. A tag that is still on messages cannot be deleted."
      confirmTestID="tag-delete-confirm" label="Delete tag" confirm={() => void remove()} />
  </View>
}

const problemText: Record<string, string> = {
  unavailable: 'the mail server is unavailable',
  folder_changed: 'a folder changed on the server',
  message_missing: 'a message is no longer on the server',
  keyword_unsupported: 'the server does not accept custom keywords',
  rejected: 'the server rejected a keyword',
  unconfirmed: 'a keyword change could not be confirmed',
}
