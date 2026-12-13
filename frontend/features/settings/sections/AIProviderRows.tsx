// Shared "Runs on" + optional "Ollama address" rows for AI tagging and Semantic search.
import { Select, TextField } from '../../../ui/controls'
import { SettingsRow } from '../kit'

export function AIProviderRows(props: {
  provider: string
  baseUrl: string
  connection?: { configured?: boolean; host?: string } | null
  ollamaDescription?: string
  onChange: (patch: { provider?: 'ollama' | 'openai'; baseUrl?: string }) => void
}) {
  const remote = () => props.provider === 'openai'
  return <>
    <SettingsRow title="Runs on">
      <Select label="Runs on" class="w-[320px] max-w-full" value={props.provider || 'ollama'}
        change={value => props.onChange({ provider: value as 'ollama' | 'openai' })}
        items={[
          { label: 'Local Ollama', value: 'ollama' },
          {
            label: props.connection?.configured ? `AI provider · ${props.connection.host}` : 'AI provider (not connected)',
            value: 'openai',
            disabled: !props.connection?.configured && props.provider !== 'openai',
          },
        ]} />
    </SettingsRow>
    {!remote() ? <SettingsRow title="Ollama address" description={props.ollamaDescription}>
      <TextField class="w-[320px] max-w-full" accessibilityLabel="Ollama address" value={props.baseUrl}
        change={value => props.onChange({ baseUrl: value })} />
    </SettingsRow> : null}
  </>
}
