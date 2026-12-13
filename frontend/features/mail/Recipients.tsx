// Recipient chips, the reference's MailRecipients: each address becomes a chip once it is ended
// with Enter, a comma or a semicolon; Backspace in the empty field takes the last chip back to edit.
// The value stays one comma-separated string, so the draft saves the chips and the text being typed.
import { effect, signal, untracked, View } from 'nsh'
import { Text } from '../../ui/text'
import { Input } from 'nsh/base'
import { mailSender, splitRecipients } from '../../data/mail'
import { icon } from '../../ui/icons'

export { splitRecipients }
import { useField } from '../../ui/controls'
import { Icon } from '../../ui/primitives'
import { personHue, tokenColor, focusRing } from '../../ui/theme'
import { lookClass } from '../../ui/look'

export function Recipients(props: { value: string; change: (value: string) => void; placeholder?: string; testID?: string; trailing?: any }) {
  const field = useField()
  const chips = signal<string[]>(splitRecipients(props.value))
  const pending = signal('')
  let emitted = props.value
  // A value from outside (a loaded draft, a reply) replaces the chips.
  effect(() => {
    const next = props.value
    untracked(() => {
      if (next === emitted) return
      emitted = next
      chips.set(splitRecipients(next))
      pending.set('')
    })
  })
  function update() {
    emitted = [...chips(), ...(pending().trim() ? [pending().trim()] : [])].join(', ')
    props.change(emitted)
  }
  function commit() {
    if (!pending().trim()) return
    chips.set([...chips(), ...splitRecipients(pending())])
    pending.set('')
    update()
  }
  function change(text: string) {
    const parts = text.split(/[,;\n]/)
    if (parts.length > 1) {
      chips.set([...chips(), ...parts.slice(0, -1).map(part => part.trim()).filter(Boolean)])
      pending.set(parts.at(-1) ?? '')
    } else {
      pending.set(text)
    }
    update()
  }
  function remove(index: number) {
    chips.set(chips().filter((_, i) => i !== index))
    update()
  }
  const address = (recipient: string) => mailSender(recipient).address || recipient
  return <View class={lookClass("flex-row flex-wrap items-center gap-1.5 min-h-9 rounded-control border border-input bg-card px-2 py-1 focus-within:border-primary")}>
    {chips().map((recipient, index) => <View testID={'recipient-' + recipient} accessibilityLabel={recipient}
      class={`flex-row items-center gap-1.5 min-h-6 pl-2 pr-0.5 rounded-full bg-c-${personHue(address(recipient))}/12`}>
      <View class={`w-1.5 h-1.5 rounded-full bg-c-${personHue(address(recipient))}`} />
      <Text class="text-small text-foreground-strong max-w-[260px] truncate">{recipient}</Text>
      <View role="button" focusable accessibilityLabel={`Remove ${recipient}`} onPress={() => remove(index)}
        class={focusRing + ' w-5 h-5 items-center justify-center rounded-full hover:bg-hover'}><Icon src={icon.close} size={11} color={tokenColor('muted-foreground')} /></View>
    </View>)}
    <Input testID={props.testID} accessibilityLabel={field?.label ?? props.placeholder} value={pending()} placeholder={chips().length ? '' : props.placeholder}
      onChange={event => change(event.value)} onSubmit={commit}
      onKeyPress={event => { if (event.key === 'Backspace' && !pending() && chips().length) { pending.set(chips().at(-1)!); chips.set(chips().slice(0, -1)); update() } }}
      class={lookClass("flex-1 min-w-[120px] h-7 text-body text-foreground-strong bg-transparent border-0")} />
    {props.trailing ?? null}
  </View>
}
