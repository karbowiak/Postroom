// About: the reference's AboutSettings. The reference reads the app name, version, commit, runtime
// and the "Built with" stack from GET /api/system, which the contract does not have; the version
// comes from /api/status and the stack chips name the parts this build is known to use.
import { View } from 'nsh'
import { Text } from '../../../ui/text'
import { keyLabel } from '../../../data/keys'
import { useWorkspace } from '../../../state/workspace'
import { Badge } from '../../../ui/controls'
import { Icon, Kbd } from '../../../ui/primitives'
import { hexToOklch, oklchToRgba } from '../../../ui/palette'
import { tokenColor } from '../../../ui/theme'
import { si } from '../icons'
import { IconTile, SettingsGroup } from '../kit'
import { lookClass } from '../../../ui/look'

const features = [
  { icon: si.mail, tone: 'c-green', title: 'Mail', text: 'Any IMAP account, kept in a fast local index with live push, drafts, outbox and undo.' },
  { icon: si['calendar-days'], tone: 'c-cyan', title: 'Calendar & contacts', text: 'Nextcloud or any CalDAV and CardDAV server, edited in place without losing fields.' },
  { icon: si.search, tone: 'c-blue', title: 'Search', text: 'PostgreSQL full-text search plus semantic search by meaning across your whole archive.' },
  { icon: si.sparkles, tone: 'c-yellow', title: 'AI tagging', text: 'Local Ollama or a provider you choose suggests tags. Your own decisions always win.' },
  { icon: si.plug, tone: 'c-purple', title: 'MCP server', text: 'Agents can read and act on your mail, calendar and contacts through OAuth-scoped tools.' },
]

const principles = [
  'Self-hosted: your mail index, vectors and settings live in SQLite on your own server, one database per account.',
  'Credentials and API keys are encrypted at rest and never shown back in full.',
  'Remote images and trackers stay blocked until you allow a sender.',
  'Nothing is sent to an AI provider unless you connect one and choose it.',
]

const stack = ['Rust', 'SQLite', 'Native Shell']

export function AboutSection() {
  const { status } = useWorkspace()
  const primary = () => {
    const raw = tokenColor('primary')
    const { l, c, h } = hexToOklch(raw.startsWith('#') ? raw : '#047857')
    return {
      glow: oklchToRgba(l, c, h, 0.22),
      dark: oklchToRgba(l * 0.55, c * 0.55, h),
    }
  }
  return <View testID="settings-section-about" class="gap-4">
    {/* The reference's .about-hero: an accent glow from the top-left corner, and a logo tile in an accent gradient with a colored shadow. */}
    <View testID="about-hero" class={lookClass("tablet:flex-row tablet:items-center gap-[18px] p-[22px] rounded-card border border-border bg-background-muted")}
      style={{ backgroundImage: `radial-gradient(ellipse at 0% 0%, ${primary().glow}, transparent 60%)` }}>
      <View class="w-16 h-16 rounded-[18px] items-center justify-center" style={{
        backgroundImage: `linear-gradient(135deg, ${tokenColor('primary')}, ${primary().dark})`,
        boxShadow: `0 10px 30px -12px ${tokenColor('primary')}`,
      }}>
        <Icon src={si['mail-open']} size={32} color={tokenColor('background')} />
      </View>
      <View class="flex-1 gap-1">
        <Text class="text-hero font-bold tracking-[-0.02em] text-foreground-strong">Postroom</Text>
        <Text class="text-small text-muted-foreground leading-[1.55] max-w-[520px]">Your mail, calendar and contacts in one self-hosted place, ready for you and your AI agents.</Text>
        <View class="flex-row flex-wrap gap-1.5 mt-3">
          <Badge label={'Version ' + (status.data()?.version ?? '…')} tone="primary" />
        </View>
      </View>
    </View>

    <SettingsGroup title="What it does" padded>
      {/* A grid as the reference's auto-fit columns: a last item alone on its row keeps the column width. */}
      <View testID="about-features" class="gap-x-5 gap-y-1" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))' } as never}>
        {features.map(feature => <View testID={'about-feature-' + feature.title} class="min-w-0 flex-row items-start gap-3 py-2.5">
          <IconTile icon={feature.icon} tone={feature.tone} size={32} />
          <View class="flex-1 gap-0.5">
            <Text class="text-small font-semibold text-foreground-strong">{feature.title}</Text>
            <Text class="text-meta text-muted-foreground leading-[1.5]">{feature.text}</Text>
          </View>
        </View>)}
      </View>
    </SettingsGroup>

    <SettingsGroup title="How it treats your data" padded>
      <View class="gap-2">
        {principles.map(item => <View class="flex-row items-start gap-2.5">
          <View class="mt-1"><Icon src={si.check} size={15} color={tokenColor('primary')} /></View>
          <Text class="flex-1 text-small text-foreground leading-[1.5]">{item}</Text>
        </View>)}
      </View>
    </SettingsGroup>

    <SettingsGroup title="Built with" padded>
      <View class="flex-row flex-wrap gap-1.5">
        {stack.map(item => <View class="h-7 px-2.5 rounded-full border border-border bg-muted items-center justify-center">
          <Text class="text-meta text-foreground">{item}</Text>
        </View>)}
      </View>
      <View class="flex-row items-center gap-1">
        <Text class="text-meta text-muted-foreground">Press</Text><Kbd keys={keyLabel('shift+/')} /><Text class="text-meta text-muted-foreground">anywhere for keyboard shortcuts.</Text>
      </View>
    </SettingsGroup>
  </View>
}
