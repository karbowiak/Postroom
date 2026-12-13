// A well-known provider: just an address and an app password; the backend fills in the servers.
// Ported from the reference's PresetAccountForm.vue. One POST /api/accounts/presets
// verifies the chosen services and saves them as one connected account group (mail with its
// outgoing server, calendars and contacts).
import { signal, View } from 'nsh'
import { Text } from '../../../ui/text'
import { openUrl } from 'nsh'
import type { Signal } from 'nsh'
import type { Schemas } from '../../../api/client'
import { EMAIL } from '../../../data/contacts'
import { useWorkspace } from '../../../state/workspace'
import { Button, Checkbox, Field, TextField } from '../../../ui/controls'
import { Note, useSettingsAction } from '../kit'
import { presetServiceLabels } from './accountProviders'
import { FormActions, FormCell, FormFeedback, FormGrid, ServiceForm } from './formParts'
import { focusRing } from '../../../ui/theme'

type PresetService = Schemas['ConnectedAccountPresetService']

export function PresetAccountForm(props: { preset: Schemas['ConnectedAccountPreset']; saved: (message: string) => void; cancel: () => void }) {
  const { api, queries } = useWorkspace()
  const preset = props.preset
  const offered = preset.services
  const label = signal('')
  const email = signal('')
  const password = signal('')
  const services: Record<PresetService, Signal<boolean>> = { mail: signal(true), calendars: signal(true), contacts: signal(true) }

  const { busy, error, notice, act } = useSettingsAction()

  const save = () => act('save', async () => {
    const address = email().trim()
    if (!EMAIL.test(address)) throw new Error('Enter your email address.')
    if (!password()) throw new Error('Enter the app password.')
    const chosen = offered.filter(service => services[service]())
    if (!chosen.length) throw new Error('Choose what to connect.')
    const name = label().trim()
    const group = await api.post('/api/accounts/presets', {
      body: { provider: preset.provider, email: address, password: password(), services: chosen, label: name },
    })
    await Promise.all([['accounts'], ['mail'], ['settings'], ['status'], ['calendar'], ['contacts']].map(key => queries.invalidate(key)))
    props.saved(`${group.label} connected`)
  }, `Could not connect ${preset.label}.`)

  return <ServiceForm bare testID={'preset-form-' + preset.provider}>
    {preset.note || preset.appPasswords ? <View class="gap-1">
      {preset.note ? <Note>{preset.note}</Note> : null}
      {preset.appPasswords ? <Text role="link" focusable testID="preset-app-passwords" onPress={() => void openUrl(preset.appPasswords)} class={focusRing + ' text-meta font-medium text-primary underline'}>Create an app password</Text> : null}
    </View> : null}
    <FormGrid>
      <FormCell><Field label="Email address" required>
        <TextField testID="preset-email" accessibilityLabel="Email address" value={email()} change={email.set} />
      </Field></FormCell>
      <FormCell><Field label="App password" required>
        <TextField testID="preset-password" accessibilityLabel="App password" masked value={password()} change={password.set} />
      </Field></FormCell>
    </FormGrid>
    <Field label="Name" description="How it appears in Postroom, e.g. Personal.">
      <TextField accessibilityLabel="Name" placeholder={preset.label} value={label()} change={label.set} />
    </Field>
    {offered.length > 1 ? <View role="group" accessibilityLabel="What to connect" class="flex-row flex-wrap gap-4">
      {/* The label text takes the pointer too; the checkbox is the one Tab stop and carries the name. */}
      {offered.map(value => <View focusable={false} testID={'preset-service-' + value} class="flex-row items-center gap-2" onPress={() => services[value].set(!services[value]())}>
        <Checkbox label={presetServiceLabels[value]} checked={services[value]()} change={services[value].set} />
        <Text importantForAccessibility="no" class="text-small text-foreground">{presetServiceLabels[value]}</Text>
      </View>)}
    </View> : null}
    <FormFeedback error={error()} notice={notice()} />
    <FormActions>
      <Button testID="preset-save" label={'Connect ' + preset.label} loading={!!busy()} press={save} />
      <Button label="Cancel" variant="ghost" tone="neutral" press={props.cancel} />
    </FormActions>
  </ServiceForm>
}
