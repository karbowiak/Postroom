// The composer modal UI over `state/composer.ts`.
import { View } from 'nsh'
import { Text } from '../../ui/text'
import { fileSize } from '../../data/format'
import { useComposer } from '../../state/composer'
import { useWorkspace } from '../../state/workspace'
import { Button, Field, Select, TextField } from '../../ui/controls'
import { icon } from '../../ui/icons'
import { Modal } from '../../ui/Modal'
import { Icon, Spacer } from '../../ui/primitives'
import { focusRing, isPhone, tokenColor } from '../../ui/theme'
import { Recipients } from './Recipients'
import { lookClass } from '../../ui/look'

export function ComposerModal() {
  const { mail } = useWorkspace()
  const { composer: c } = useComposer()
  const accounts = () => (mail.accounts.data() ?? []).map(a => ({ value: String(a.id), label: `${a.label} · ${a.email}` }))
  const statusText = () => c.uploading() ? 'Attaching…' : ({ idle: 'Drafts save automatically', saving: 'Saving…', saved: 'Saved', error: 'Not saved' })[c.status()]
  const copyToggle = (label: string, shown: () => boolean, show: () => void) => shown() ? null
    : <Button label={label} variant="ghost" tone="neutral" size="xs" press={show} testID={'composer-show-' + label.toLowerCase()} />
  return <Modal full open={c.open()} close={() => void c.close()} title="New message" width={720} testID="composer"
    footer={<>{c.confirmDiscard()
      ? <View testID="composer-confirm-discard" class="flex-1 flex-row items-center gap-2 flex-wrap">
        <Text class="text-small text-foreground-strong">Discard this draft?</Text>
        <Spacer />
        <Button label="Keep editing" variant="ghost" tone="neutral" press={() => c.confirmDiscard.set(false)} />
        <Button label="Discard draft" variant="soft" tone="error" press={() => void c.discard()} testID="composer-discard-confirm" />
      </View>
      : <>
        <Button icon={icon.trash} variant="ghost" tone="neutral" accessibilityLabel="Discard draft" disabled={c.loading()} press={() => c.confirmDiscard.set(true)} testID="composer-discard" />
        <Button icon={icon.clip} variant="ghost" tone="neutral" accessibilityLabel="Attach files" loading={c.uploading()} disabled={c.loading()}
          press={() => void c.attach()} testID="composer-attach" />
        <Text testID="composer-status" accessibilityLiveRegion="polite" class="text-meta text-muted-foreground self-center">{statusText()}</Text>
        <Spacer />
        <Button label="Send" icon={icon.send} loading={c.busy()} disabled={c.loading() || c.uploading() || !c.recipientCount()} press={() => void c.sendNow()} testID="composer-send" />
      </>}</>}>
    {c.loading()
      ? <View testID="composer-loading" accessibilityLabel="Opening draft" accessibilityState={{ busy: true }} accessibilityLiveRegion="polite" class="flex-row items-center gap-2 py-10 justify-center">
        <Icon src={icon.loader} size={16} /><Text class="text-small text-muted-foreground">Opening draft…</Text>
      </View>
      : <>
        <Field label="To">
          <Recipients value={c.to()} change={c.to.set} placeholder="Add recipients" testID="composer-to"
            trailing={<View class="flex-row gap-0.5">
              {copyToggle('Cc', c.showCc, () => c.showCc.set(true))}
              {copyToggle('Bcc', c.showBcc, () => c.showBcc.set(true))}
            </View>} />
        </Field>
        {c.showCc() ? <Field label="Cc"><Recipients value={c.cc()} change={c.cc.set} placeholder="Copy recipients" testID="composer-cc" /></Field> : null}
        {c.showBcc() ? <Field label="Bcc"><Recipients value={c.bcc()} change={c.bcc.set} placeholder="Hidden recipients" testID="composer-bcc" /></Field> : null}
        {/* Side by side on wider screens; stacked on a phone, where the dialog fills the screen. */}
        <View class={isPhone() ? 'gap-4' : 'flex-row gap-3'}>
          <Field label="Subject" class="flex-1"><TextField value={c.subject()} change={c.subject.set} placeholder="Add a subject" testID="composer-subject" /></Field>
          <Field label="From" class={isPhone() ? '' : 'w-[260px]'}>
            <Select value={c.account() === null ? null : String(c.account())} items={accounts()} label="Send from" change={value => void c.changeAccount(Number(value))} />
          </Field>
        </View>
        <TextField value={c.text()} change={c.text.set} multiline placeholder="Write your message…" accessibilityLabel="Message" testID="composer-body" class="min-h-[240px]" />
        {c.attachments().length ? <View testID="composer-attachments" class="flex-row flex-wrap gap-2">
          {c.attachments().map(file => <View testID={'composer-file-' + file.id} class={lookClass("flex-row items-center gap-2 min-h-8 pl-2.5 pr-1 rounded-control bg-muted")}>
            <Icon src={icon.clip} size={14} />
            <Text class="text-small text-foreground-strong max-w-[220px] truncate">{file.filename}</Text>
            <Text class="text-meta text-muted-foreground tabular-nums">{fileSize(file.size)}</Text>
            <View role="button" focusable accessibilityLabel={`Remove ${file.filename}`} onPress={() => void c.removeAttachment(file.id)}
              class={focusRing + ' w-6 h-6 items-center justify-center rounded-[6px] hover:bg-hover'}><Icon src={icon.close} size={13} color={tokenColor('muted-foreground')} /></View>
          </View>)}
        </View> : null}
        {!c.recipientCount() && c.draft() ? <Text class="text-meta text-muted-foreground">Add a recipient to send.</Text> : null}
      </>}
  </Modal>
}
