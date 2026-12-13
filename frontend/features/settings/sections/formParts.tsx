// Layout pieces of the account forms: `.service-form`, `.settings-form-grid`, `.settings-actions`
// and `.service-subhead` from the reference.
import { View } from 'nsh'
import { Text } from '../../../ui/text'
import { Alert } from '../../../ui/controls'
import { isPhone } from '../../../ui/theme'
import { lookClass } from '../../../ui/look'

/** A form inside an account card: a bordered panel tinted toward the accent. `bare` drops the border (inside the add panel). */
export function ServiceForm(props: { children?: any; bare?: boolean; testID?: string }) {
  return <View testID={props.testID} class={lookClass('gap-3 ' + (props.bare ? '' : 'p-3.5 mt-1.5 rounded-card border border-primary/35'))}>{props.children}</View>
}

/** Two fields side by side; one column on a phone. */
export function FormGrid(props: { children?: any }) {
  return <View class={isPhone() ? 'gap-3' : 'flex-row gap-[22px]'}>{props.children}</View>
}

export function FormCell(props: { children?: any }) {
  return <View class="flex-1 min-w-0">{props.children}</View>
}

export function FormActions(props: { children?: any }) {
  return <View class="flex-row flex-wrap items-center gap-3">{props.children}</View>
}

export function Subhead(props: { label: string }) {
  return <Text class="mt-1.5 text-small font-semibold text-foreground-strong">{props.label}</Text>
}

/** The error and notice of a form's action. */
export function FormFeedback(props: { error: string; notice: string }) {
  return <>
    {props.error ? <Alert tone="error" title={props.error} testID="form-error" /> : null}
    {props.notice ? <Text accessibilityLiveRegion="polite" class="text-small text-muted-foreground">{props.notice}</Text> : null}
  </>
}
