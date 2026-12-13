// The MCP view, ported from the reference's ConnectView.vue: the hero with the endpoint, the access
// switch, ChatGPT setup steps, connection facts, the tool catalogue and the personal token.
import { colorScheme, computed, View, windowSize } from 'nsh'
import { Text } from '../../ui/text'
import type { ImageAsset } from 'nsh/types'
import activityIcon from '../../assets/icons/activity.svg'
import calendarIcon from '../../assets/icons/calendar-days.svg'
import contactsIcon from '../../assets/icons/contact-round.svg'
import copyIcon from '../../assets/icons/copy.svg'
import keyIcon from '../../assets/icons/key-round.svg'
import linkIcon from '../../assets/icons/link.svg'
import listChecks from '../../assets/icons/list-checks.svg'
import mailIcon from '../../assets/icons/mail.svg'
import pencilIcon from '../../assets/icons/pencil.svg'
import plugZap from '../../assets/icons/plug-zap.svg'
import shieldCheck from '../../assets/icons/shield-check.svg'
import alertIcon from '../../assets/icons/triangle-alert.svg'
import wrench from '../../assets/icons/wrench.svg'
import { toneColor } from '../../data/activity'
import { isLocalEndpoint, setupSteps, toolGroups } from '../../data/mcp'
import type { ToolIcon } from '../../data/mcp'
import { useWorkspace } from '../../state/workspace'
import { Alert, Button } from '../../ui/controls'
import { defaultAccent, hexToOklch, oklchToRgba } from '../../ui/palette'
import { Icon } from '../../ui/primitives'
import { hasRail, tokenColor } from '../../ui/theme'
import { Card, CardTitle, Dashboard, DashboardGrid, StatusPill, wide } from '../../ui/dashboard'
import { McpAccessSetting, PersonalToken } from './McpSettings'
import { lookClass } from '../../ui/look'

const narrowWidth = computed(() => !hasRail())
const singleToolColumn = computed(() => windowSize().width < 560)

const toolIcons: Record<ToolIcon, ImageAsset> = { mail: mailIcon, pencil: pencilIcon, calendar: calendarIcon, contacts: contactsIcon, activity: activityIcon }

/**
 * The reference's --grad and --aurora-a, from the active accent as ui/palette.ts derives accent-fill:
 * the fill, then its hue turned 22° and 55°. Inline styles take sRGB, so we convert OKLCH to rgba().
 */
function accentGradients(dark: boolean, primaryHex: string) {
  const source = primaryHex.startsWith('#') ? primaryHex : (dark ? defaultAccent.dark : defaultAccent.light)
  const { c, h } = hexToOklch(source)
  const l = dark ? 0.8 : 0.74
  const chroma = Math.min(c, dark ? 0.15 : 0.16)
  const fill = (lightness: number, turn: number, alpha = 1) => oklchToRgba(lightness, chroma, (h + turn) % 360, alpha)
  return {
    tile: `linear-gradient(135deg, ${fill(l, 0)}, ${fill(l, 22)} 50%, ${fill(l - 0.02, 55)})`,
    glow: `0 10px 24px -12px ${fill(l, 0, dark ? 0.3 : 0.26)}`,
    aurora: `radial-gradient(ellipse at top left, ${fill(l, 0, dark ? 0.12 : 0.084)}, transparent 60%)`,
  }
}

function Hero() {
  const { mcp } = useWorkspace()
  const look = () => accentGradients(colorScheme() === 'dark', tokenColor('primary'))
  const narrow = () => narrowWidth()
  return <Card testID="mcp-hero" class={narrow() ? 'gap-4 p-5' : 'flex-row items-start gap-5 px-7 py-[26px]'} style={{ backgroundImage: look().aurora }}>
    <View class="w-[52px] h-[52px] rounded-[15px] items-center justify-center" style={{ backgroundImage: look().tile, boxShadow: look().glow }}>
      <Icon src={plugZap} size={26} color={tokenColor('primary-foreground')} />
    </View>
    <View class={(narrow() ? 'w-full' : 'flex-1') + ' min-w-0 gap-3'}>
      <View class="flex-row flex-wrap items-center gap-3">
        <Text role="header" class="text-hero font-semibold text-foreground-strong">Connect your assistant</Text>
        <StatusPill testID="mcp-status" label={mcp.readiness()} off={mcp.readiness() !== 'Ready'} />
      </View>
      <Text class="max-w-[560px] text-body leading-[1.6] text-muted-foreground">
        Search mail, calendars and contacts from ChatGPT or any MCP client, through one authenticated endpoint. Write tools request confirmation by default in ChatGPT; client settings control remembered approvals.
      </Text>
      <View class={lookClass("flex-row items-center gap-2.5 max-w-[680px] rounded-row border border-border bg-muted py-1.5 pr-1.5 pl-3.5")}>
        <Icon src={linkIcon} size={15} color={tokenColor('primary')} />
        <Text testID="mcp-endpoint" class="flex-1 min-w-0 truncate font-mono text-small text-foreground-strong">{mcp.endpoint()}</Text>
        <Button testID="mcp-copy" icon={copyIcon} label="Copy" size="sm" accessibilityLabel="Copy endpoint" disabled={!mcp.endpoint()} press={() => void mcp.copyEndpoint()} />
      </View>
      {isLocalEndpoint(mcp.endpoint())
        ? <Alert testID="mcp-local" tone="warning" icon={alertIcon} title="Local connection"
          description="Local MCP clients can connect now. ChatGPT needs an HTTPS address; set PUBLIC_URL before linking OAuth." />
        : null}
    </View>
  </Card>
}

function Steps() {
  return <Card>
    <CardTitle icon={listChecks} title="Set up ChatGPT" />
    <View class="gap-3.5">
      {setupSteps.map((step, index) => <View class="flex-row items-start gap-3">
        <View class="w-6 h-6 rounded-full bg-active items-center justify-center">
          <Text class="text-meta font-bold text-primary">{String(index + 1)}</Text>
        </View>
        <Text class="flex-1 text-small leading-[1.55] text-foreground">{step}</Text>
      </View>)}
    </View>
  </Card>
}

function Connection() {
  const { mcp } = useWorkspace()
  const localClients = () => (mcp.status.data()?.mcp.authentication ?? ['personal_bearer_token']).includes('personal_bearer_token') ? 'Personal bearer token' : 'Not available'
  const facts = (): [string, string][] => [
    ['Transport', mcp.transport()],
    ['Authentication', mcp.authentication()],
    ['Access', 'Separate read, mail.write, mail.send, calendar.write and contacts.write scopes'],
    ['Local clients', localClients()],
  ]
  return <Card testID="mcp-connection">
    <CardTitle icon={shieldCheck} title="Connection" />
    <View class="mb-1.5">
      {facts().map(([term, value], index) => <View class={'flex-row gap-3 py-3 ' + (index ? 'border-t border-border' : '')}>
        <Text class="w-[180px] shrink text-small text-muted-foreground">{term}</Text>
        <Text class="flex-1 text-small text-foreground">{value}</Text>
      </View>)}
    </View>
  </Card>
}

function Tools() {
  return <Card testID="mcp-tools" style={wide}>
    <CardTitle icon={wrench} title="Available tools" />
    <View class="gap-3" style={{ display: 'grid', gridTemplateColumns: singleToolColumn() ? 'minmax(0, 1fr)' : 'repeat(auto-fit, minmax(240px, 1fr))' } as never}>
      {toolGroups.map(group => <View testID={'tool-group-' + group.label} class={lookClass("min-w-0 gap-1 rounded-row border border-border p-3.5")}>
        <View class="flex-row items-center gap-2 mb-1.5">
          <Icon src={toolIcons[group.icon]} size={15} color={tokenColor(toneColor[group.tone]!)} />
          <Text role="header" class="text-small font-semibold text-foreground-strong">{group.label}</Text>
        </View>
        {group.tools.map(tool => <View class="gap-0.5 py-1.5">
          <Text class="font-mono text-meta font-semibold text-foreground-strong">{tool.name}</Text>
          <Text class="text-meta leading-[1.5] text-muted-foreground">{tool.description}</Text>
        </View>)}
      </View>)}
    </View>
  </Card>
}

export function McpPage() {
  return <Dashboard testID="mcp-page">
    <Hero />
    <DashboardGrid columns={narrowWidth() ? 'minmax(0, 1fr)' : undefined}>
      <Card style={wide} class="py-3"><McpAccessSetting /></Card>
      <Steps />
      <Connection />
      <Tools />
      <Card style={wide}>
        <CardTitle icon={keyIcon} title="Local clients" />
        <PersonalToken />
      </Card>
    </DashboardGrid>
  </Dashboard>
}
