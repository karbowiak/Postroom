import { colorScheme, openUrl, signal, View } from 'nsh'
import { Text } from '../../../ui/text'
import { ColorArea, ColorField, ColorPicker, ColorSlider, Popover, Slider } from 'nsh/base'
import { accentColors, defaultAppearance, interfaceFonts, readingFonts, readingSizeRange } from '../../../state/appearance'
import type { AccentPreset, Appearance } from '../../../state/appearance'
import { useWorkspace } from '../../../state/workspace'
import { interfaceFamilies, readingFamilies, systemFamily } from '../../../ui/fonts'
import { Button, Select, Switch } from '../../../ui/controls'
import { Icon, SegmentedControl } from '../../../ui/primitives'
import { hexToOklch } from '../../../ui/palette'
import { accentFor, schemeFamilies, schemeFor, schemes } from '../../../ui/schemes'
import type { Scheme, SchemeMode } from '../../../ui/schemes'
import { isPhone, tokenColor, focusRing } from '../../../ui/theme'
import { si } from '../icons'
import { ChoiceCard, ChoiceTitle, GlyphSegments, SettingsGroup, SettingsRow } from '../kit'
import { lookClass } from '../../../ui/look'
import { tip } from '../../../ui/tooltip'

const modes = [
  { value: 'system', label: 'System', icon: si.monitor }, { value: 'light', label: 'Light', icon: si.sun }, { value: 'dark', label: 'Dark', icon: si.moon },
] as const
const scales = [{ value: 'small', label: 'Small' }, { value: 'default', label: 'Default' }, { value: 'large', label: 'Large' }, { value: 'larger', label: 'Larger' }] as const
const densities = [{ value: 'comfortable', label: 'Comfortable' }, { value: 'compact', label: 'Compact' }] as const
/** The reference's corner glyph: a 12pt top-right corner stroke at each setting's radius. */
const cornerGlyph = (radius: number) => (selected: boolean) => <View class={'w-3 h-3 ' + (selected ? 'border-foreground-strong' : 'border-muted-foreground')}
  style={{ borderTopWidth: 1.5, borderRightWidth: 1.5, borderTopRightRadius: radius }} />
const corners = [
  { value: 'rounded', label: 'Rounded', glyph: cornerGlyph(8) }, { value: 'soft', label: 'Soft', glyph: cornerGlyph(4) }, { value: 'square', label: 'Square', glyph: cornerGlyph(0) },
] as const
/** Each typeface card previews its own font; System previews the platform's. */
const typefaceFamily = (font: Appearance['font']) => interfaceFamilies[font] ?? systemFamily
const depths = [{ value: 'elevated', label: 'Elevated' }, { value: 'flat', label: 'Flat' }] as const
const presets = Object.keys(accentColors) as AccentPreset[]

/** `repeat(auto-fill, minmax(min, 1fr))`: as many equal columns as fit, measured from the row's width. */
function Grid(props: { min: number; gap?: number; children?: any; label?: string }) {
  const width = signal(0)
  const gap = () => props.gap ?? 10
  const columns = () => Math.max(1, Math.floor((width() + gap()) / (props.min + gap())))
  const cell = () => width() ? (width() - gap() * (columns() - 1)) / columns() : props.min
  const items = () => [props.children].flat(Infinity).filter(Boolean)
  return <View role="radiogroup" accessibilityLabel={props.label} onLayout={event => width.set(event.bounds.size.width)}
    class="flex-row flex-wrap" style={{ gap: gap() }}>
    {items().map(child => <View style={{ width: cell() }}>{child}</View>)}
  </View>
}

/** A scheme family's card: a small picture of the interface in its own colors. */
function SchemePreview(props: { scheme: Scheme }) {
  const s = () => props.scheme
  return <View class="flex-row gap-1.5 h-[84px] p-2 overflow-hidden rounded-[9px]" style={{ backgroundColor: s().canvas }}>
    <View class="gap-1 pt-0.5" style={{ width: '26%' }}>
      <View class="w-2.5 h-2.5 rounded-[3px]" style={{ backgroundColor: s().accent }} />
      <View class="h-[5px] rounded-full opacity-55" style={{ backgroundColor: s().muted }} />
      <View class="h-[5px] rounded-full opacity-55" style={{ backgroundColor: s().muted, width: '60%' }} />
    </View>
    <View class="flex-1 gap-1 p-2 rounded-[6px] border" style={{ backgroundColor: s().surface, borderColor: s().overlay }}>
      <View class="h-[5px] rounded-full opacity-90" style={{ backgroundColor: s().ink, width: '75%' }} />
      <View class="h-[5px] rounded-full opacity-55" style={{ backgroundColor: s().muted }} />
      <View class="h-[9px] rounded-full" style={{ backgroundColor: s().accent, width: '38%' }} />
      <View class="flex-row gap-1 mt-0.5">
        {Object.values(s().palette).map(value => <View class="w-[7px] h-[7px] rounded-full" style={{ backgroundColor: value }} />)}
      </View>
    </View>
  </View>
}

/** An accent swatch drawn as it will render: the accent's hue at the fill lightness, its ink on top. */
function Swatch(props: { label: string; color: string; selected: boolean; icon?: keyof typeof si; press: () => void; testID?: string; exact?: boolean }) {
  const fill = () => props.exact ? props.color : accentFor(props.color, 'dark')
  const ink = () => {
    const { l } = hexToOklch(fill())
    return l > 0.6 ? '#1a2420' : '#ffffff'
  }
  return <View role="radio" focusable testID={props.testID} accessibilityLabel={props.label} tooltip={tip(props.label)}
    accessibilityState={{ selected: props.selected, checked: props.selected }} onPress={props.press}
    class={lookClass(focusRing + ' ' + ('w-[34px] h-[34px] rounded-full items-center justify-center hover:scale-[1.08] motion-reduce:transform-none '
      + (props.selected ? 'ring-2 ring-primary ring-offset-2 ring-offset-card' : '')))}
    style={{ backgroundColor: fill() }}>
    {props.selected ? <Icon src={si.check} size={16} color={ink()} /> : props.icon ? <Icon src={si[props.icon]} size={16} color={ink()} /> : null}
  </View>
}

export function AppearanceSection() {
  const { settings } = useWorkspace()
  const a = settings.appearance
  const value = () => a.appearance()
  const update = (changes: Partial<Appearance>) => a.update(changes)
  const viewMode = (): SchemeMode => colorScheme() === 'light' ? 'light' : 'dark'
  const activeScheme = () => schemeFor(viewMode() === 'dark' ? value().schemeDark : value().schemeLight, viewMode())
  const families = () => schemeFamilies.map(family => ({
    ...family,
    preview: family.variants.find(variant => variant.mode === viewMode()) || family.variants[0]!,
    modes: [...new Set(family.variants.map(variant => variant.mode))],
  }))
  const familyName = (scheme: Scheme) => schemeFamilies.find(family => family.id === scheme.family)!.name
  const schemeLabel = (scheme: Scheme) => {
    const family = familyName(scheme)
    return scheme.family === 'postroom' || scheme.name === family ? family : `${family} ${scheme.name}`
  }
  const schemeChoices = (mode: SchemeMode) => schemes.filter(scheme => scheme.mode === mode).map(scheme => ({ label: schemeLabel(scheme), value: scheme.id }))
  const chooseFamily = (id: string) => {
    const variants = schemes.filter(scheme => scheme.family === id)
    update({
      schemeDark: (variants.find(scheme => scheme.mode === 'dark')?.id || value().schemeDark) as Appearance['schemeDark'],
      schemeLight: (variants.find(scheme => scheme.mode === 'light')?.id || value().schemeLight) as Appearance['schemeLight'],
    })
  }
  const customColor = () => value().accentCustom || accentColors.violet
  const picking = signal(false)

  return <View testID="settings-section-appearance" class="gap-4">
    <SettingsGroup title="Color scheme">
      <SettingsRow title="Mode" description="Follow your system, or keep one mode. Each mode remembers its own scheme.">
        <View class={isPhone() ? '' : 'min-w-[240px]'}>
          <GlyphSegments label="Color mode" items={modes} value={a.mode()} change={mode => a.setMode(mode)} />
        </View>
      </SettingsRow>
      <SettingsRow stacked>
        <Grid min={136} label="Color scheme">
          {families().map(family => <ChoiceCard class="flex-1" testID={'scheme-' + family.id} label={family.name} selected={activeScheme().family === family.id}
            press={() => chooseFamily(family.id)}>
            <SchemePreview scheme={family.preview} />
            <View class="gap-0.5 px-0.5 pb-0.5">
              <ChoiceTitle label={family.name} selected={activeScheme().family === family.id} />
              <Text class="text-label text-muted-foreground leading-[1.4]">{family.modes.length === 1
                ? `${family.modes[0] === 'dark' ? 'Dark' : 'Light'} only` : family.description}</Text>
            </View>
          </ChoiceCard>)}
        </Grid>
      </SettingsRow>
      <SettingsRow title="Dark scheme" description="Used while the color mode is dark.">
        <Select testID="scheme-dark" label="Dark scheme" class={isPhone() ? 'w-full' : 'w-[320px]'} value={value().schemeDark}
          items={schemeChoices('dark')} change={id => update({ schemeDark: id as Appearance['schemeDark'] })} />
      </SettingsRow>
      <SettingsRow title="Light scheme" description="Used while the color mode is light."
        extra={activeScheme().source ? <View testID="scheme-source" role="link" focusable accessibilityLabel={familyName(activeScheme()) + ' palette'} tooltip={tip(activeScheme().source)}
          onPress={() => void openUrl(activeScheme().source)} class={focusRing + ' flex-row items-center gap-1 self-start mt-0.5 hover:opacity-80'}>
          <Text class="text-meta font-medium text-primary">{familyName(activeScheme()) + ' palette'}</Text>
          <Icon src={si['arrow-up-right']} size={12} color={tokenColor('primary')} />
        </View> : null}>
        <Select testID="scheme-light" label="Light scheme" class={isPhone() ? 'w-full' : 'w-[320px]'} value={value().schemeLight}
          items={schemeChoices('light')} change={id => update({ schemeLight: id as Appearance['schemeLight'] })} />
      </SettingsRow>
    </SettingsGroup>

    <SettingsGroup title="Accent">
      <SettingsRow stacked title="Accent color" description="Selection, unread markers, today and primary buttons. Any color is tuned to stay readable.">
        <View role="radiogroup" accessibilityLabel="Accent color" class="flex-row flex-wrap items-center gap-2.5">
          <Swatch testID="accent-scheme" label="Match the color scheme" color={activeScheme().accent} exact icon="palette"
            selected={value().accent === 'scheme'} press={() => update({ accent: 'scheme' })} />
          <View class="w-px h-[22px] mx-0.5 bg-border" />
          {presets.map(preset => <Swatch testID={'accent-' + preset} label={preset} color={accentColors[preset]}
            selected={value().accent === preset} press={() => update({ accent: preset })} />)}
          <Popover open={picking()} onOpenChange={event => picking.set(event.open)} placement="bottom"
            popupClass={lookClass("rounded-card border border-border bg-popover p-3 shadow-xl")}
            trigger={<Swatch testID="accent-custom" label="Custom color" color={customColor()} icon="pipette"
              selected={value().accent === 'custom'} press={() => picking.set(!picking())} />}>
            <ColorPicker value={customColor()} onChangeEnd={event => update({ accent: 'custom', accentCustom: event.formatted.slice(0, 7) })}>
              <View class="gap-2.5 w-[220px]">
                <ColorArea accessibilityLabel="Custom accent color" class={lookClass(focusRing + ' h-[140px] rounded-row')} panelClass={lookClass("rounded-row")}
                  thumbClass={lookClass("w-4 h-4 rounded-full border-2 border-white shadow-sm")} />
                <ColorSlider channel="hue" colorSpace="hsb" accessibilityLabel="Hue" class={focusRing + ' h-4 justify-center px-2 rounded-full'}
                  trackClass="h-3 rounded-full" thumbClass={lookClass("w-4 h-4 rounded-full border-2 border-white shadow-sm")} />
                <ColorField accessibilityLabel="Hex color" class={lookClass(focusRing + ' h-8 rounded-control border border-border bg-card px-2 text-small text-foreground-strong')} />
              </View>
            </ColorPicker>
          </Popover>
        </View>
      </SettingsRow>
      <SettingsRow title="Background glow" description="A wash of the accent color behind the interface.">
        <RangeControl label="Background glow strength" value={value().glow} min={0} max={100} step={5}
          text={value().glow ? `${value().glow}%` : 'Off'} change={glow => update({ glow })} />
      </SettingsRow>
    </SettingsGroup>

    <SettingsGroup title="Text and layout">
      <SettingsRow title="Interface size" description="Scales navigation, lists and controls together.">
        <View class={isPhone() ? "" : "shrink-0 min-w-[200px]"}><SegmentedControl label="Interface size" items={scales} value={value().scale} change={scale => update({ scale })} /></View>
      </SettingsRow>
      <SettingsRow stacked title="Typeface" description="The font for menus, lists and headings.">
        <Grid min={150} label="Typeface">
          {(Object.entries(interfaceFonts) as [Appearance['font'], (typeof interfaceFonts)[Appearance['font']]][]).map(([key, font]) =>
            <ChoiceCard testID={'font-' + key} label={font.label} selected={value().font === key} press={() => update({ font: key })} class={lookClass("flex-1 rounded-row px-3.5 py-3 gap-1")}>
              <Text class="text-display font-semibold leading-[1.15] tracking-[-0.01em] text-foreground-strong" style={{ fontFamily: typefaceFamily(key) }}>Aa</Text>
              <ChoiceTitle label={font.label} selected={value().font === key} />
              <Text class="text-meta text-foreground" style={{ fontFamily: typefaceFamily(key) }}>Inbox · 3 unread</Text>
              <Text class="mt-0.5 text-label text-muted-foreground">{font.note}</Text>
            </ChoiceCard>)}
        </Grid>
      </SettingsRow>
      <SettingsRow stacked title="Reading text" description="Font and size for plain-text messages, notes and event descriptions.">
        <Grid min={136} label="Reading font">
          {(Object.entries(readingFonts) as [Appearance['readingFont'], (typeof readingFonts)[Appearance['readingFont']]][]).map(([key, font]) =>
            <ChoiceCard testID={'reading-font-' + key} label={font.label} selected={value().readingFont === key} press={() => update({ readingFont: key })} class={lookClass("flex-1 rounded-row px-3.5 py-3 gap-1")}>
              <Text class={'mb-2 leading-[1.55] text-foreground-strong ' + (isPhone() ? 'line-clamp-2' : '')}
                style={{ fontFamily: readingFamilies[key] ?? typefaceFamily(value().font), fontSize: isPhone() ? 14 : value().readingSize }}>Thanks for the notes — let's go through the rest on Friday.</Text>
              <ChoiceTitle label={font.label} selected={value().readingFont === key} />
              <Text class="mt-0.5 text-label text-muted-foreground">{font.note}</Text>
            </ChoiceCard>)}
        </Grid>
        <RangeControl label="Reading text size" value={value().readingSize} min={readingSizeRange.min} max={readingSizeRange.max} step={1}
          text={`${value().readingSize}px`} change={readingSize => update({ readingSize })} />
      </SettingsRow>
      <SettingsRow title="Density" description="Compact fits more messages, people and days on screen.">
        <View class={isPhone() ? "" : "shrink-0 min-w-[200px]"}><SegmentedControl label="Density" items={densities} value={value().density} change={density => update({ density })} /></View>
      </SettingsRow>
    </SettingsGroup>

    <SettingsGroup title="Surfaces and motion">
      <SettingsRow title="Depth" description="Elevated cards float with soft shadows and frosted bars; flat keeps crisp edges.">
        <View class={isPhone() ? "" : "shrink-0 min-w-[200px]"}><SegmentedControl label="Depth" items={depths} value={value().depth} change={depth => update({ depth })} /></View>
      </SettingsRow>
      <SettingsRow title="Corners" description="Roundness of cards, rows and controls.">
        <View class={isPhone() ? "" : "shrink-0 min-w-[200px]"}><GlyphSegments label="Corners" items={corners} value={value().corners} change={next => update({ corners: next })} /></View>
      </SettingsRow>
      <SettingsRow title="Reduce motion" description="Turns off pulses, fades and slide transitions."
        toggle={() => update({ motion: value().motion === 'reduced' ? 'full' : 'reduced' })}>
        <Switch testID="reduce-motion" label="Reduce motion" checked={value().motion === 'reduced'} change={on => update({ motion: on ? 'reduced' : 'full' })} />
      </SettingsRow>
    </SettingsGroup>

    <View class="flex-row items-center justify-between gap-3">
      <Text testID="appearance-state" accessibilityLiveRegion="polite" class="text-meta text-muted-foreground">{
        a.state() === 'saving' ? 'Saving…'
          : a.state() === 'saved' ? 'Saved to your account'
            : a.state() === 'error' ? 'Could not save; showing your saved settings'
              : 'Changes apply instantly'}</Text>
      <Button testID="appearance-reset" label="Reset to defaults" icon={si['rotate-ccw']} variant="ghost" tone="neutral"
        disabled={JSON.stringify(value()) === JSON.stringify(defaultAppearance)} press={() => a.reset()} />
    </View>
  </View>
}

/** USlider with its value beside it, `.range-control`. */
function RangeControl(props: { label: string; value: number; min: number; max: number; step: number; text: string; change: (value: number) => void }) {
  return <View class={'flex-row items-center gap-3 ' + (isPhone() ? 'w-full' : 'w-[260px]')}>
    <Slider accessibilityLabel={props.label} value={props.value} min={props.min} max={props.max} step={props.step}
      onChange={event => props.change(Number(event.value))} class="flex-1 h-5 justify-center"
      trackClass="h-1.5 rounded-full bg-muted" indicatorClass="h-1.5" rangeClass="rounded-full bg-primary"
      thumbClass={lookClass("w-4 h-4 rounded-full bg-card border-2 border-primary shadow-sm focus-visible:border-foreground-strong")} />
    <Text class="w-11 text-right text-meta text-muted-foreground tabular-nums">{props.text}</Text>
  </View>
}
