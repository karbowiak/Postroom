import { computed, effect, Scroll, signal, untracked, View } from 'nsh'
import { Text } from '../../ui/text'
import type { ScrollRef, ViewRef } from 'nsh/types'
import checkIcon from '../../assets/icons/check.svg'
import contactIcon from '../../assets/icons/contact-round.svg'
import shieldIcon from '../../assets/icons/shield.svg'
import shieldCheckIcon from '../../assets/icons/shield-check.svg'
import alertIcon from '../../assets/icons/circle-alert.svg'
import { fileAttachments, formatAddresses, mailHeaderDate, messageSender, serverKeywordLabels } from '../../data/mail'
import type { MailMessage, MailTag } from '../../data/mail'
import { useWorkspace } from '../../state/workspace'
import { Button } from '../../ui/controls'
import { icon } from '../../ui/icons'
import { EmptyState } from '../../ui/layout'
import { Avatar, Icon, Pane, Spacer, TagPill } from '../../ui/primitives'
import { isPhone, tokenColor, focusRing } from '../../ui/theme'
import { AttachmentChip } from './AttachmentChip'
import { MailToolbar } from './MailToolbar'
import mailOpen from '../../assets/icons/mail-open.svg'
import { MessageBody } from './MessageBody'
import { ConversationMap, ConversationRow, EarlierMessages, senderName } from './Conversation'
import type { ConversationMessage, MapSection } from './Conversation'
import { errorMessage } from '../../api/errors'
import { lookClass } from '../../ui/look'
import { tip } from '../../ui/tooltip'

/** A small square button beside a tag: accept, reject or remove. */
function TagButton(props: { label: string; icon: any; tone: string; press: () => void }) {
  return <View role="button" focusable accessibilityLabel={props.label} tooltip={tip(props.label)} onPress={props.press}
    class={focusRing + ' w-6 h-6 items-center justify-center rounded-[6px] hover:bg-hover'}><Icon src={props.icon} size={13} color={tokenColor(props.tone)} /></View>
}

/** A tag in the header: a suggestion has accept and reject, an accepted tag has remove, as in the reference. */
function HeaderTag(props: { tag: MailTag }) {
  const { mail } = useWorkspace()
  const suggested = () => props.tag.state === 'suggested'
  return <View class="flex-row items-center gap-0.5">
    <TagPill tag={props.tag} />
    {suggested() ? <>
      <TagButton label={`Accept ${props.tag.name}`} icon={checkIcon} tone="c-green" press={() => void mail.tag(props.tag.id, 'accept')} />
      <TagButton label={`Reject ${props.tag.name}`} icon={icon.close} tone="c-red" press={() => void mail.tag(props.tag.id, 'reject')} />
    </> : <TagButton label={`Remove ${props.tag.name}`} icon={icon.close} tone="muted-foreground" press={() => void mail.tag(props.tag.id, 'remove')} />}
  </View>
}

function ReaderHeader(props: { message: MailMessage; hasHtml: boolean }) {
  const { mail, queries, contacts, navigate } = useWorkspace()
  const sender = () => messageSender(props.message)
  const fromLine = () => props.message.fromName.trim() ? `${props.message.fromName.trim()} <${props.message.fromAddress}>` : props.message.fromAddress
  const placement = () => mail.activePlacement()
  const tags = () => props.message.tags.filter(t => t.state !== 'rejected')
  const keywords = () => serverKeywordLabels(placement()?.serverKeywords ?? [])
  const recipients = () => formatAddresses(props.message.addresses, ['to', 'cc']) || 'Undisclosed recipients'
  const expanded = signal(false)
  effect(() => { props.message.id; untracked(() => expanded.set(false)) })
  // A sender in the address book links to their contact card.
  const contact = queries.query(() => sender().address.includes('@') ? ['contacts', 'by-email', sender().address.toLowerCase()] : false,
    () => contacts.lookup(sender().address).catch(() => null))
  return <View class="gap-3 px-6 pt-5 pb-4 border-b border-border">
    <View class="flex-row items-start gap-3">
      <Avatar name={sender().name} />
      <View class="flex-1 min-w-0 gap-1">
        {/* The sender, then their tags and the date on the same line, as Apple Mail sets it. */}
        <View testID="reader-sender-line" class="flex-row items-center gap-x-2 gap-y-1 flex-wrap">
          <Text class="shrink text-lead font-bold text-foreground-strong truncate">{sender().name}</Text>
          {sender().address !== sender().name ? <Text class="shrink text-small text-muted-foreground truncate">{sender().address}</Text> : null}
          {contact.data() ? <View role="link" focusable testID="sender-contact" accessibilityLabel={`Open ${contact.data()!.name || sender().name} in Contacts`}
            tooltip={tip(`Open ${contact.data()!.name || sender().name} in Contacts`)} onPress={() => navigate({ view: 'contacts', entityId: String(contact.data()!.id) })}
            class={focusRing + ' w-6 h-6 items-center justify-center rounded-[6px] hover:bg-hover'}><Icon src={contactIcon} size={15} color={tokenColor('primary')} /></View> : null}
          <Spacer />
          {tags().map(tag => <HeaderTag tag={tag} />)}
          {keywords().map(keyword => <View testID={'server-keyword-' + keyword} accessibilityLabel={`Server keyword ${keyword}`} tooltip={tip('Server keyword')}
            class="min-h-5 px-1.5 rounded-[6px] border border-dashed border-border justify-center">
            <Text class="text-meta text-muted-foreground">{keyword}</Text>
          </View>)}
          <Text class="text-meta text-muted-foreground ml-1">{mailHeaderDate(props.message.sentAt)}</Text>
        </View>
        <Text role="header" accessibilityLevel={2} class="text-title text-foreground-strong">{props.message.subject || '(No subject)'}</Text>
        {/* The recipients, then remote content and the text version on the same line, so the header stays short. */}
        <View class="flex-row items-center gap-x-3 gap-y-1 flex-wrap">
          <View role="button" focusable testID="toggle-details" accessibilityLabel="Show message details" accessibilityState={{ expanded: expanded() }}
            onPress={() => expanded.set(!expanded())} class={focusRing + ' shrink flex-row items-center gap-1 max-w-full rounded-[6px] hover:bg-hover'}>
            <Text class="shrink text-meta text-muted-foreground truncate">{'To: ' + recipients()}</Text>
            <Icon src={expanded() ? icon.up : icon.down} size={12} />
          </View>
          {/* One group at the right, so the status and the toggle wrap together on a narrow reader. */}
          <View class="ml-auto shrink max-w-full flex-row flex-wrap items-center gap-x-3 gap-y-1">
            <RemoteNotice />
            {props.hasHtml ? <View class={focusRing + ' rounded-[6px]'} role="button" focusable onPress={() => mail.textView.set(!mail.textView())} testID="toggle-text-view"
              accessibilityLabel={mail.textView() ? 'Show formatted email' : 'Show text version'}>
              <Text class="text-meta text-muted-foreground underline">{mail.textView() ? 'Formatted' : 'Text version'}</Text>
            </View> : null}
          </View>
        </View>
      </View>
    </View>
    {expanded() ? <View testID="message-details" class={lookClass("gap-1 rounded-control bg-muted px-3 py-2.5")}>
      {([['From', fromLine()], ['To', recipients()], ['Date', mailHeaderDate(props.message.sentAt)], ['Folder', placement()?.folder ?? '']] as const)
        .map(([label, value]) => <View class="flex-row gap-3">
          <Text class="w-14 text-meta font-semibold text-muted-foreground">{label}</Text>
          <View selectable class="flex-1"><Text class="text-meta text-foreground-strong">{value}</Text></View>
        </View>)}
    </View> : null}
  </View>
}

/**
 * Remote content, the reference's MailHtmlView privacy notice: blocked with Allow once and Always
 * allow (Block sender when the sender is allowed), or a summary once allowed; then how many
 * resources the safe view left out.
 */
function RemoteNotice() {
  const { mail } = useWorkspace()
  const render = () => mail.textView() ? undefined : mail.rendered.data()?.render
  // A browser frame or a native fragment: once allowed, the backend keeps the remote images in either.
  const formatted = () => !!render()?.frameUrl || render()?.nativeHtml != null
  const blocked = () => formatted() && !!render()!.externalCount && !render()!.externalAllowed
  const allowed = () => formatted() && !!render()!.externalCount && render()!.externalAllowed
  const omitted = () => `${render()?.failed} ${render()?.failed === 1 ? 'resource was' : 'resources were'} omitted from the safe view.`
  return <>
    {blocked() ? <View testID="remote-blocked" class="shrink max-w-full flex-row flex-wrap items-center gap-1.5">
      <Icon src={shieldIcon} size={14} color={tokenColor('c-orange')} />
      <Text class="text-meta font-medium text-foreground-strong" accessibilityLabel={`External content blocked, ${render()!.externalCount} ${render()!.externalCount === 1 ? 'resource' : 'resources'}`}>
        {`Remote content blocked (${render()!.externalCount})`}</Text>
      <Button label="Allow once" variant="soft" tone="neutral" size="xs" press={() => mail.external.set('once')} testID="remote-allow-once" />
      <AlwaysAllow address={render()!.senderAddress} />
    </View> : null}
    {allowed() ? <View testID="remote-allowed" class="shrink max-w-full flex-row flex-wrap items-center gap-1.5">
      <Icon src={shieldCheckIcon} size={14} color={tokenColor('c-green')} />
      <Text class="shrink text-meta text-muted-foreground" tooltip={tip('External content allowed')}>{render()!.alwaysAllowed ? `Allowed for ${render()!.allowedBy ?? render()!.senderAddress}` : 'Allowed for this message'}</Text>
      {render()!.alwaysAllowed
        ? <Button label="Block sender" variant="ghost" tone="neutral" size="xs" press={() => void mail.senderPolicy(false)} testID="remote-block" />
        : <AlwaysAllow address={render()!.senderAddress} ghost />}
    </View> : null}
    {render()?.failed ? <Text testID="remote-omitted" class="text-meta text-muted-foreground"
      accessibilityLabel={omitted()} tooltip={tip(omitted())}>{`${render()!.failed} omitted`}</Text> : null}
  </>
}

/** Always allow the sender's address: later mail from it loads remote content by itself. */
function AlwaysAllow(props: { address?: string | null; ghost?: boolean }) {
  const { mail } = useWorkspace()
  return <Button label="Always allow" variant={props.ghost ? 'ghost' : 'soft'} tone="neutral" size="xs" disabled={!props.address}
    accessibilityLabel={props.address ? `Always allow ${props.address}` : 'Always allow'}
    press={() => void mail.senderPolicy(true)} testID="remote-always" />
}

/** Placeholder lines while a message loads, the reference's ReaderSkeleton. */
function ReaderSkeleton() {
  return <View testID="reader-loading" accessibilityLabel="Loading message…" accessibilityState={{ busy: true }} accessibilityLiveRegion="polite"
    class={lookClass("gap-5 px-6 pt-5 animate-pulse motion-reduce:animate-none")}>
    <View class="flex-row gap-3">
      <View class={lookClass("w-10 h-10 rounded-row bg-muted")} />
      <View class="flex-1 gap-2 pt-1">
        <View class="h-3 rounded-full bg-muted" style={{ width: '35%' }} />
        <View class="h-4 rounded-full bg-muted" style={{ width: '70%' }} />
        <View class="h-2.5 rounded-full bg-muted" style={{ width: '45%' }} />
      </View>
    </View>
    {[90, 82, 95, 60].map(width => <View class="h-3 rounded-full bg-muted" style={{ width: `${width}%` }} />)}
    <Text class="text-small text-muted-foreground">Loading message…</Text>
  </View>
}

/** The most earlier messages of a conversation the reader shows above the open one before folding them. */
const EARLIER_SHOWN = 3

export function Reader() {
  const { mail, paneFocus } = useWorkspace()
  const message = () => mail.message.data()
  const html = () => mail.textView() ? null : mail.html.data()
  // Computed: a refetch of the open message keeps the reader's body instead of rebuilding it.
  const state = computed(() => message() ? 'message' : mail.readerId() === null ? 'empty' : mail.message.error() ? 'error' : 'loading')
  let errorClose: ViewRef | undefined
  paneFocus.paneStop('reader', () => state() === 'error' ? errorClose : undefined)
  const sameStrings = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i])
  const attachmentKeys = computed(() => {
    const m = message()
    return m ? fileAttachments(m.attachments).map(f => `${m.id}:${f.part}:${f.filename}:${f.size}`) : []
  }, { equals: sameStrings })
  const hasAttachments = computed(() => attachmentKeys().length > 0)
  /** The body is the mail's own page in a web view (the backend's frame or native document). */
  const webBody = () => !mail.textView() && !!(mail.frame() || mail.nativeDocument())

  // The conversation around the open message: earlier messages above it (the nearest few, the rest
  // folded into one row), later ones below. Each is a row; pressing one opens it.
  const conversation = () => mail.conversation.data() ?? []
  const index = () => conversation().findIndex(m => m.current)
  const earlier = () => index() > 0 ? conversation().slice(0, index()) : []
  const later = () => index() >= 0 ? conversation().slice(index() + 1) : []
  const unfold = signal(false)
  const shownEarlier = () => unfold() || earlier().length <= EARLIER_SHOWN ? earlier() : earlier().slice(-EARLIER_SHOWN)

  // Where the reader lays out its parts, for the map: rows and the open message by key, the body
  // inside the open message, the quotes inside the body, and the scroll view's own measures.
  const placed = signal<Record<string, { y: number; height: number }>>({})
  const place = (key: string) => (y: number, height: number) => {
    const current = placed()[key]
    if (current?.y !== y || current?.height !== height) placed.set({ ...placed(), [key]: { y, height } })
    if (key === 'open' && focusOpen && y > 0) { focusOpen = false; scroller?.scrollTo({ y, animated: false }) }
  }
  const bodyBox = signal(0)
  const bodyTop = signal(0)
  const quotes = signal<number[]>([])
  const content = signal(0)
  const viewport = signal(0)
  const offset = signal(0)
  let scroller: ScrollRef | undefined
  // With earlier messages above it, a newly opened message scrolls into view once laid out.
  let focusOpen = false
  effect(() => {
    mail.readerId()
    untracked(() => { unfold.set(false); quotes.set([]); placed.set({}); focusOpen = true })
  })
  const sections = computed((): MapSection[] => {
    const at = placed()
    const row = (m: ConversationMessage): MapSection[] => at['m' + m.id]
      ? [{ key: 'm' + m.id, name: senderName(m), ...at['m' + m.id]!, current: false, message: m }] : []
    const open = at.open && message() ? [{
      key: 'open', name: messageSender(message()!).name, ...at.open, current: true,
      message: conversation()[index()] ?? null,
    }] : []
    return [...shownEarlier().flatMap(row), ...open, ...later().flatMap(row)]
  })
  const quoteTops = () => quotes().map(top => (placed().open?.y ?? 0) + bodyBox() + bodyTop() + top)
  // The map shows for a conversation or a message taller than about a screen and a quarter.
  const mapped = () => !isPhone() && (conversation().length > 1 || content() > viewport() * 1.25)

  return <Pane testID="reader" region="Message" onFocusIn={() => paneFocus.focusedPane.set('reader')} class="flex-1 min-w-0">
    {state() === 'message' ? <MailToolbar message={message()} /> : null}
    {state() === 'message' ? <View class="flex-1 flex-row min-h-0">
      <Scroll ref={ref => { scroller = ref }} class="flex-1" scrollEventThrottle={16}
        onLayout={event => viewport.set(event.bounds.size.height)}
        onScroll={event => { offset.set(event.offset.y); viewport.set(event.size.height); content.set(event.contentSize.height) }}>
        <View onLayout={event => content.set(event.bounds.size.height)}>
          {shownEarlier().length < earlier().length
            ? <EarlierMessages count={earlier().length - shownEarlier().length} show={() => unfold.set(true)} /> : null}
          {shownEarlier().map(m => <ConversationRow message={m} place={place('m' + m.id)} />)}
          <View testID="reader-open-message" onLayout={event => place('open')(event.bounds.origin.y, event.bounds.size.height)}>
            <ReaderHeader message={message()!} hasHtml={Boolean(mail.html.data() || mail.frame() || mail.nativeDocument())} />
            {/* On a phone a web body runs edge to edge: the mail's own page keeps a narrow margin, so the
                width is the message's. Text and the attachments keep the reader's margins. */}
            <View class={(isPhone() ? (webBody() ? 'py-3' : 'px-5 py-6') : 'px-11 py-6') + ' gap-5'} style={{ maxWidth: 820 }}
              onLayout={event => bodyBox.set(event.bounds.origin.y)}>
              {hasAttachments() ? <View testID="reader-attachments" class={'flex-row flex-wrap gap-2 ' + (isPhone() && webBody() ? 'px-4' : '')}>
                {attachmentKeys().map((_, index) => <AttachmentChip messageId={message()!.id} file={fileAttachments(message()!.attachments)[index]!} />)}
              </View> : null}
              <View onLayout={event => bodyTop.set(event.bounds.origin.y)}>
                <MessageBody message={message()!} html={html()} remote={!!mail.rendered.data()?.render.externalAllowed}
                  onQuotes={tops => quotes.set(tops)} />
              </View>
            </View>
          </View>
          {later().map(m => <ConversationRow message={m} place={place('m' + m.id)} />)}
        </View>
      </Scroll>
      {mapped() ? <ConversationMap sections={sections} content={content} viewport={viewport} offset={offset} quotes={quoteTops}
        scrollTo={(y, animated) => scroller?.scrollTo({ y, animated: !!animated })} /> : null}
    </View>
      : state() === 'loading' ? <ReaderSkeleton />
        : state() === 'error' ? <EmptyState testID="reader-error" icon={alertIcon} tone="c-red" title="This message could not be opened"
          description={errorMessage(mail.message.error(), 'Try again in a moment.')}
          action={<Button ref={r => { errorClose = r }} label="Close message" icon={icon.close} variant="soft" tone="neutral" press={mail.close} testID="reader-error-close" />} />
          : <EmptyState testID="reader-empty" icon={mailOpen} tone="primary" title="Select a message" description="Choose a message from the list to read it here." />}
  </Pane>
}
