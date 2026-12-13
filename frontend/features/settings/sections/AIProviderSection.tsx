// AI provider, ported from the reference's AIProviderSettings: the OpenAI-compatible endpoint and
// its key (AIProviderSection), and what model requests cost (AIUsage). GET /api/ai/usage/summary supplies the 24-hour
// and 30-day totals and the most recent model groups. Token counts and costs no request reported
// are null and show as unavailable. The contract has no per-request list (the reference's Recent requests).
import { computed, effect, Scroll, signal, untracked, View } from 'nsh'
import { Text } from '../../../ui/text'
import type { Schemas } from '../../../api/client'
import { money, tokenTotal } from '../../../data/activity'
import { loadFailed } from '../../../state/query'
import { useWorkspace } from '../../../state/workspace'
import { Alert, Badge, Button, Select, TextField } from '../../../ui/controls'
import { isPhone } from '../../../ui/theme'
import { LoadError, Note, RowActions, SettingsGroup, SettingsRow, useSettingsAction } from '../kit'
import { aiPresets } from '../../../data/aiProviders'
import { Rows } from './rows'
import { formatCount, plural } from '../../../data/format'
import { lookClass } from '../../../ui/look'

const CUSTOM = '__custom'
const purposes: Record<string, string> = { classify: 'Tagging', extract: 'Inbox highlights', embed: 'Embedding', search: 'Search query', test: 'Test' }

/** The saved AI connection, shared by AI provider, AI tagging and Semantic search. */
export function useAiConnection() {
  const { api, queries } = useWorkspace()
  return queries.query(() => ['configuration', 'ai', 'provider'], () => api.get('/api/configuration/ai/provider'))
}

export function AIUsage() {
  const usage = useWorkspace().activity.usage
  const windows = () => {
    const data = usage.data()
    return data ? [{ label: 'Last 24 hours', totals: data.day, id: 'day' }, { label: 'Last 30 days', totals: data.month, id: 'month' }] : []
  }
  const totalsDetail = (totals: Schemas['UsageWindowTotals']) => {
    const tokens = tokenTotal(totals)
    return [plural(totals.requests, 'request'), tokens == null ? 'tokens not reported' : plural(tokens, 'token'), totals.failed ? `${formatCount(totals.failed)} failed` : '']
      .filter(Boolean).join(' · ')
  }
  const tokens = (value: number | null | undefined) => value == null ? '—' : formatCount(value)
  const cell = 'px-2 py-2 text-small'
  // Each model request changes the totals; the table around the rows stays put.
  const failed = loadFailed(usage)
  const hasModels = computed(() => !!usage.data()?.models.length)
  return <SettingsGroup title="Requests" padded testID="ai-usage">
    {failed() ? <LoadError title="Requests could not be loaded" error={usage.error()} retry={() => void usage.refetch()} /> : <>
      <View class={'gap-3 ' + (isPhone() ? '' : 'flex-row')}>
        {windows().map(window => <View testID={'ai-usage-' + window.id} class={lookClass("flex-1 gap-0.5 rounded-card bg-muted px-3.5 py-3")}>
          <Text class="text-meta text-muted-foreground">{window.label}</Text>
          <Text class="text-page font-semibold text-foreground-strong tabular-nums"
            accessibilityLabel={window.totals.cost == null ? 'Cost not reported' : undefined}>{money(window.totals.cost)}</Text>
          <Text class="text-meta text-muted-foreground">{totalsDetail(window.totals)}</Text>
        </View>)}
      </View>
      <Note>Costs are what the provider reports for each request. Local Ollama requests cost nothing and are counted so you can compare. A dash means no request reported that measurement.</Note>
      {hasModels() ? <>
        <Text class="pt-2 text-label font-semibold uppercase tracking-[0.06em] text-muted-foreground">By model · 30 days</Text>
        {/* Listening keeps a sideways scroll here from reaching the shell's swipe Back and Forward. */}
        <Scroll horizontal onWheel={() => {}}>
          <View class="min-w-[600px] flex-1" accessibilityLabel="AI usage by model">
            <View class="flex-row">
              <Text class={cell + ' flex-1 font-medium text-muted-foreground'}>Model</Text>
              <Text class={cell + ' w-[120px] font-medium text-muted-foreground'}>Use</Text>
              <Text class={cell + ' w-[80px] text-right font-medium text-muted-foreground'}>Requests</Text>
              <Text class={cell + ' w-[150px] text-right font-medium text-muted-foreground'}>Tokens in / out</Text>
              <Text class={cell + ' w-[90px] text-right font-medium text-muted-foreground'}>Cost</Text>
            </View>
            {usage.data()!.models.map(row => <View class={'flex-row border-t border-border ' + (row.failed ? 'bg-c-red/5' : '')}>
              <View class={cell + ' flex-1 flex-row min-w-0'}>
                <Text class="font-mono text-small text-foreground-strong truncate">{row.model}</Text>
                {row.provider ? <Text class="text-small text-muted-foreground">{' · ' + row.provider}</Text> : null}
              </View>
              <Text class={cell + ' w-[120px] text-foreground'}>{purposes[row.purpose] || row.purpose}</Text>
              <Text class={cell + ' w-[80px] text-right tabular-nums text-foreground'}>{formatCount(row.requests)}</Text>
              <Text class={cell + ' w-[150px] text-right tabular-nums text-foreground'}>{`${tokens(row.inputTokens)} / ${tokens(row.outputTokens)}`}</Text>
              <Text class={cell + ' w-[90px] text-right tabular-nums text-foreground'}>{money(row.cost)}</Text>
            </View>)}
          </View>
        </Scroll>
      </> : <Note>{usage.loading() ? 'Loading…' : 'No model requests in the last 30 days.'}</Note>}
    </>}
  </SettingsGroup>
}

export function AIProviderSection() {
  const { api, toasts } = useWorkspace()
  const connection = useAiConnection()
  const baseUrl = signal<string>(aiPresets[0].baseUrl)
  const apiKey = signal('')
  const custom = signal(false)
  let filled = false
  // The form starts from the saved address once it loads.
  effect(() => {
    const saved = connection.data()
    untracked(() => {
      if (!saved || filled) return
      filled = true
      if (saved.baseUrl) {
        baseUrl.set(saved.baseUrl)
        custom.set(!aiPresets.some(item => item.baseUrl === saved.baseUrl))
      }
    })
  })
  const draftUrl = () => baseUrl()
  const preset = () => custom() ? CUSTOM : baseUrl()
  const presetItems = [...aiPresets.map(item => ({ label: item.label, value: item.baseUrl as string })), { label: 'Other OpenAI-compatible', value: CUSTOM }]
  const sameHost = () => {
    const saved = connection.data()
    try {
      return !!saved?.configured && new URL(baseUrl()).host === saved.host
    } catch {
      return false
    }
  }
  const { busy, error, act } = useSettingsAction(() => connection.refetch())

  const save = () => act('save', async () => {
    const result = await api.patch('/api/configuration/ai/provider', { body: { baseUrl: baseUrl().trim(), ...(apiKey() ? { key: apiKey() } : {}) } })
    apiKey.set('')
    toasts.notify({ title: `Connected to ${result.host}`, tone: 'success' })
  }, 'Could not connect. Check the key.')
  const disconnect = () => act('disconnect', async () => {
    await api.patch('/api/configuration/ai/provider', { body: { baseUrl: '' } })
    toasts.notify({ title: 'AI provider disconnected' })
  }, 'Could not disconnect the AI provider. Try again.')

  const failed = loadFailed(connection)
  return <View testID="settings-section-aiprovider" class="gap-4">
    {failed()
      ? <LoadError title="The AI connection could not be loaded" error={connection.error()} retry={() => void connection.refetch()} />
      : <SettingsGroup title="AI provider" titleHidden padded testID="ai-connection"
        description="An OpenAI-compatible endpoint such as Requesty or OpenRouter. Tagging and semantic search can each use it instead of local Ollama. The key is stored encrypted with your account."
        actions={<View testID="ai-connection-state"><Badge label={connection.data()?.configured ? connection.data()!.host : 'Not connected'}
          tone={connection.data()?.configured ? 'primary' : 'neutral'} /></View>}>
        <Rows>
          <SettingsRow title="Provider">
            <Select label="Provider" class="w-[320px] max-w-full" value={preset()} items={presetItems}
              change={value => { custom.set(value === CUSTOM); if (value !== CUSTOM) baseUrl.set(value) }} />
          </SettingsRow>
          <SettingsRow title="API address" description="Must be approved for this Postroom instance.">
            <TextField class="w-[320px] max-w-full" testID="ai-base-url" accessibilityLabel="API address" value={draftUrl()}
              change={value => { baseUrl.set(value); custom.set(!aiPresets.some(item => item.baseUrl === value)) }} submit={() => void save()} />
          </SettingsRow>
          <SettingsRow title="API key" description={sameHost() && connection.data()?.hasKey
            ? `Saved key ${connection.data()!.keyHint}. Leave blank to keep it.` : 'Paste a key from your provider dashboard.'}>
            <TextField class="w-[320px] max-w-full" testID="ai-api-key" accessibilityLabel="API key" masked value={apiKey()}
              placeholder={sameHost() && connection.data()?.hasKey ? '••••••••' + connection.data()!.keyHint.slice(1) : ''}
              change={value => apiKey.set(value)} submit={() => void save()} />
          </SettingsRow>
          {error() ? <Alert title={error()} tone="error" class="my-2" /> : null}
          <RowActions>
            <View class="flex-1 flex-row flex-wrap items-center gap-2">
              <Button testID="ai-connect" label={connection.data()?.configured ? 'Save & test' : 'Connect'} loading={!!busy()} press={() => void save()} />
              {connection.data()?.configured ? <Button label="Disconnect" variant="ghost" tone="neutral" disabled={!!busy()} press={() => void disconnect()} /> : null}
              <Note>The key is checked by listing the provider's models.</Note>
            </View>
          </RowActions>
        </Rows>
      </SettingsGroup>}
  </View>
}
