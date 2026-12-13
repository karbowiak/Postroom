// AI: the provider every AI feature shares at the top, then a tab for each feature and one for
// what requests cost. /settings/search, /settings/ai-highlights and /settings/ai-usage open their tab.
import { signal, View } from 'nsh'
import { useWorkspace } from '../../../state/workspace'
import { SegmentedControl } from '../../../ui/primitives'
import { AIProviderSection, AIUsage } from './AIProviderSection'
import { AITaggingSection } from './AITaggingSection'
import { HighlightsSection } from './HighlightsSection'
import { SearchSection } from './SearchSection'

type Tab = 'tagging' | 'search' | 'highlights' | 'usage'
const tabs = [
  { value: 'tagging', label: 'Tagging', testID: 'ai-tab-tagging' },
  { value: 'search', label: 'Search', testID: 'ai-tab-search' },
  { value: 'highlights', label: 'Highlights', testID: 'ai-tab-highlights' },
  { value: 'usage', label: 'Usage', testID: 'ai-tab-usage' },
] as const
const tabOfSegment: Record<string, Tab> = { search: 'search', 'ai-usage': 'usage', 'ai-highlights': 'highlights' }
const bodies: Record<Tab, () => any> = { tagging: AITaggingSection, search: SearchSection, highlights: HighlightsSection, usage: AIUsage }

export function AISection() {
  const { settings } = useWorkspace()
  const tab = signal<Tab>(tabOfSegment[settings.segment()] ?? 'tagging')
  return <View testID="settings-section-ai-page" class="gap-4">
    <AIProviderSection />
    <SegmentedControl label="AI features" items={tabs} value={tab()} change={value => tab.set(value)} />
    {(() => {
      const Body = bodies[tab()]
      return <Body />
    })()}
  </View>
}
