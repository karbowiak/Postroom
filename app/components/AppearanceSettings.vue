<script setup lang="ts">
import {
  accentColors,
  defaultAppearance,
  interfaceFonts,
  readingFonts,
  readingSizeRange,
  type AccentPreset,
  type Appearance,
} from '#shared/appearance'
import { schemeFamilies, schemeFor, schemes, type Scheme, type SchemeMode } from '#shared/schemes'

const { appearance, update, state } = useAppearance()
const colorMode = useColorMode()
// The system preference is only known in the browser. Hydrate the server's preview first, then
// update it through Vue so production also replaces the initial inline colours.
const previewMode = useState('appearance:preview-mode', () => ({
  value: colorMode.value,
  preference: colorMode.preference,
}))
onMounted(() => {
  watch(
    () => ({ value: colorMode.value, preference: colorMode.preference }),
    value => {
      previewMode.value = value
    },
    { immediate: true },
  )
})

const modes = [
  { value: 'system', label: 'System', icon: 'i-lucide-monitor' },
  { value: 'light', label: 'Light', icon: 'i-lucide-sun' },
  { value: 'dark', label: 'Dark', icon: 'i-lucide-moon' },
]
const scales = [
  { value: 'small', label: 'Small' },
  { value: 'default', label: 'Default' },
  { value: 'large', label: 'Large' },
  { value: 'larger', label: 'Larger' },
] as const
const densities = [
  { value: 'comfortable', label: 'Comfortable' },
  { value: 'compact', label: 'Compact' },
] as const
const corners = [
  { value: 'rounded', label: 'Rounded' },
  { value: 'soft', label: 'Soft' },
  { value: 'square', label: 'Square' },
] as const
const interfaceFontOptions = Object.entries(interfaceFonts) as [
  Appearance['font'],
  (typeof interfaceFonts)[Appearance['font']],
][]
const readingFontOptions = Object.entries(readingFonts) as [
  Appearance['readingFont'],
  (typeof readingFonts)[Appearance['readingFont']],
][]
const depths = [
  { value: 'elevated', label: 'Elevated' },
  { value: 'flat', label: 'Flat' },
] as const
const presets = Object.keys(accentColors) as AccentPreset[]

/** The mode currently on screen; previews and "active" follow it. */
const viewMode = computed<SchemeMode>(() => (previewMode.value.value === 'light' ? 'light' : 'dark'))
const activeScheme = computed(() =>
  schemeFor(
    viewMode.value === 'dark' ? appearance.value.schemeDark : appearance.value.schemeLight,
    viewMode.value,
  ),
)
const families = computed(() =>
  schemeFamilies.map(family => ({
    ...family,
    preview: family.variants.find(variant => variant.mode === viewMode.value) || family.variants[0]!,
    modes: [...new Set(family.variants.map(variant => variant.mode))],
  })),
)
const customColor = computed(() => appearance.value.accentCustom || accentColors.violet)

function familyName(scheme: Scheme) {
  return schemeFamilies.find(family => family.id === scheme.family)!.name
}
function schemeLabel(scheme: Scheme) {
  const family = familyName(scheme)
  return scheme.family === 'postroom' || scheme.name === family ? family : `${family} ${scheme.name}`
}
function schemeChoices(mode: SchemeMode) {
  return schemes
    .filter(scheme => scheme.mode === mode)
    .map(scheme => ({ label: schemeLabel(scheme), value: scheme.id }))
}
function previewStyle(scheme: Scheme) {
  return {
    '--pv-canvas': scheme.canvas,
    '--pv-surface': scheme.surface,
    '--pv-overlay': scheme.overlay,
    '--pv-ink': scheme.ink,
    '--pv-muted': scheme.muted,
    '--pv-accent': scheme.accent,
  }
}
function chooseFamily(id: string) {
  const variants = schemes.filter(scheme => scheme.family === id)
  update({
    schemeDark: variants.find(scheme => scheme.mode === 'dark')?.id || appearance.value.schemeDark,
    schemeLight: variants.find(scheme => scheme.mode === 'light')?.id || appearance.value.schemeLight,
  })
}
function reset() {
  update(defaultAppearance)
}
</script>

<template>
  <div class="settings-stack">
    <section class="setting-group" aria-labelledby="appearance-scheme">
      <h3 id="appearance-scheme" class="setting-group-title">Colour scheme</h3>
      <div class="setting-row">
        <div class="setting-copy">
          <strong>Mode</strong>
          <span>Follow your system, or keep one mode. Each mode remembers its own scheme.</span>
        </div>
        <div class="segmented" role="group" aria-label="Colour mode">
          <button
            v-for="mode in modes"
            :key="mode.value"
            :class="{ active: previewMode.preference === mode.value }"
            :aria-pressed="previewMode.preference === mode.value"
            @click="colorMode.preference = mode.value"
          >
            <UIcon :name="mode.icon" />{{ mode.label }}
          </button>
        </div>
      </div>
      <div class="setting-row setting-row-stacked">
        <div class="scheme-grid" role="radiogroup" aria-label="Colour scheme">
          <button
            v-for="family in families"
            :key="family.id"
            :class="['scheme-card', { active: activeScheme.family === family.id }]"
            :style="previewStyle(family.preview)"
            role="radio"
            :aria-checked="activeScheme.family === family.id"
            @click="chooseFamily(family.id)"
          >
            <span class="scheme-preview" aria-hidden="true">
              <span class="scheme-preview-rail">
                <span class="scheme-preview-dot" />
                <span class="scheme-preview-bar" />
                <span class="scheme-preview-bar short" />
              </span>
              <span class="scheme-preview-card">
                <span class="scheme-preview-line ink" />
                <span class="scheme-preview-line" />
                <span class="scheme-preview-pill" />
                <span class="scheme-preview-palette">
                  <span
                    v-for="(color, name) in family.preview.palette"
                    :key="name"
                    :style="{ background: color }"
                  />
                </span>
              </span>
            </span>
            <span class="scheme-label">
              <strong>
                {{ family.name }}
                <UIcon v-if="activeScheme.family === family.id" name="i-lucide-check" />
              </strong>
              <span>
                {{
                  family.modes.length === 1
                    ? `${family.modes[0] === 'dark' ? 'Dark' : 'Light'} only`
                    : family.description
                }}
              </span>
            </span>
          </button>
        </div>
      </div>
      <div class="setting-row scheme-variants">
        <UFormField label="Dark scheme">
          <USelect
            :model-value="appearance.schemeDark"
            :items="schemeChoices('dark')"
            class="w-56"
            @update:model-value="update({ schemeDark: String($event) })"
          />
        </UFormField>
        <UFormField label="Light scheme">
          <USelect
            :model-value="appearance.schemeLight"
            :items="schemeChoices('light')"
            class="w-56"
            @update:model-value="update({ schemeLight: String($event) })"
          />
        </UFormField>
        <a
          v-if="activeScheme.source"
          :href="activeScheme.source"
          target="_blank"
          rel="noopener noreferrer"
          class="scheme-source"
        >
          {{ familyName(activeScheme) }} palette <UIcon name="i-lucide-arrow-up-right" />
        </a>
      </div>
    </section>

    <section class="setting-group" aria-labelledby="appearance-accent">
      <h3 id="appearance-accent" class="setting-group-title">Accent</h3>
      <div class="setting-row setting-row-stacked">
        <div class="setting-copy">
          <strong>Accent colour</strong>
          <span>
            Selection, unread markers, today and primary buttons. Any colour is tuned to stay readable.
          </span>
        </div>
        <div class="accent-swatches" role="radiogroup" aria-label="Accent colour">
          <button
            :class="['accent-swatch', 'scheme', { active: appearance.accent === 'scheme' }]"
            :style="{ '--swatch': activeScheme.accent }"
            role="radio"
            :aria-checked="appearance.accent === 'scheme'"
            title="Match the colour scheme"
            @click="update({ accent: 'scheme' })"
          >
            <UIcon :name="appearance.accent === 'scheme' ? 'i-lucide-check' : 'i-lucide-palette'" />
            <span class="sr-only">Match the colour scheme</span>
          </button>
          <span class="accent-divider" aria-hidden="true" />
          <button
            v-for="preset in presets"
            :key="preset"
            :class="['accent-swatch', { active: appearance.accent === preset }]"
            :style="{ '--swatch': accentColors[preset] }"
            role="radio"
            :aria-checked="appearance.accent === preset"
            :title="preset"
            @click="update({ accent: preset })"
          >
            <UIcon v-if="appearance.accent === preset" name="i-lucide-check" />
            <span class="sr-only">{{ preset }}</span>
          </button>
          <label
            :class="['accent-swatch', 'custom', { active: appearance.accent === 'custom' }]"
            :style="{ '--swatch': customColor }"
            title="Custom colour"
          >
            <UIcon :name="appearance.accent === 'custom' ? 'i-lucide-check' : 'i-lucide-pipette'" />
            <input
              type="color"
              class="sr-only"
              aria-label="Custom accent colour"
              :value="customColor"
              @input="update({ accent: 'custom', accentCustom: ($event.target as HTMLInputElement).value })"
            />
          </label>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-copy">
          <strong>Background glow</strong>
          <span>A wash of the accent colour behind the interface.</span>
        </div>
        <div class="range-control">
          <USlider
            :model-value="appearance.glow"
            :min="0"
            :max="100"
            :step="5"
            aria-label="Background glow strength"
            @update:model-value="update({ glow: Number($event) })"
          />
          <span class="range-value">{{ appearance.glow ? `${appearance.glow}%` : 'Off' }}</span>
        </div>
      </div>
    </section>

    <section class="setting-group" aria-labelledby="appearance-text">
      <h3 id="appearance-text" class="setting-group-title">Text and layout</h3>
      <div class="setting-row">
        <div class="setting-copy">
          <strong>Interface size</strong>
          <span>Scales navigation, lists and controls together.</span>
        </div>
        <div class="segmented" role="group" aria-label="Interface size">
          <button
            v-for="scale in scales"
            :key="scale.value"
            :class="{ active: appearance.scale === scale.value }"
            :aria-pressed="appearance.scale === scale.value"
            @click="update({ scale: scale.value })"
          >
            {{ scale.label }}
          </button>
        </div>
      </div>
      <div class="setting-row setting-row-stacked">
        <div class="setting-copy">
          <strong>Typeface</strong>
          <span>The font for menus, lists and headings.</span>
        </div>
        <div class="font-grid" role="radiogroup" aria-label="Typeface">
          <button
            v-for="[value, font] in interfaceFontOptions"
            :key="value"
            :class="['font-card', { active: appearance.font === value }]"
            :style="{ fontFamily: font.stack }"
            role="radio"
            :aria-checked="appearance.font === value"
            @click="update({ font: value })"
          >
            <span class="font-glyph" aria-hidden="true">Aa</span>
            <strong>{{ font.label }}<UIcon v-if="appearance.font === value" name="i-lucide-check" /></strong>
            <span class="font-sample">Inbox · 3 unread</span>
            <span class="font-note">{{ font.note }}</span>
          </button>
        </div>
      </div>
      <div class="setting-row setting-row-stacked">
        <div class="setting-copy">
          <strong>Reading text</strong>
          <span>Font and size for plain-text messages, notes and event descriptions.</span>
        </div>
        <div class="font-grid reading" role="radiogroup" aria-label="Reading font">
          <button
            v-for="[value, font] in readingFontOptions"
            :key="value"
            :class="['font-card', { active: appearance.readingFont === value }]"
            role="radio"
            :aria-checked="appearance.readingFont === value"
            @click="update({ readingFont: value })"
          >
            <span class="font-reading-sample" :style="{ fontFamily: font.stack }">
              Thanks for the notes — let's go through the rest on Friday.
            </span>
            <strong
              >{{ font.label }}<UIcon v-if="appearance.readingFont === value" name="i-lucide-check"
            /></strong>
            <span class="font-note">{{ font.note }}</span>
          </button>
        </div>
        <div class="range-control">
          <USlider
            :model-value="appearance.readingSize"
            :min="readingSizeRange.min"
            :max="readingSizeRange.max"
            :step="1"
            aria-label="Reading text size"
            @update:model-value="update({ readingSize: Number($event) })"
          />
          <span class="range-value">{{ appearance.readingSize }}px</span>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-copy">
          <strong>Density</strong>
          <span>Compact fits more messages, people and days on screen.</span>
        </div>
        <div class="segmented" role="group" aria-label="Density">
          <button
            v-for="density in densities"
            :key="density.value"
            :class="{ active: appearance.density === density.value }"
            :aria-pressed="appearance.density === density.value"
            @click="update({ density: density.value })"
          >
            {{ density.label }}
          </button>
        </div>
      </div>
    </section>

    <section class="setting-group" aria-labelledby="appearance-surfaces">
      <h3 id="appearance-surfaces" class="setting-group-title">Surfaces and motion</h3>
      <div class="setting-row">
        <div class="setting-copy">
          <strong>Depth</strong>
          <span>Elevated cards float with soft shadows and frosted bars; flat keeps crisp edges.</span>
        </div>
        <div class="segmented" role="group" aria-label="Depth">
          <button
            v-for="depth in depths"
            :key="depth.value"
            :class="{ active: appearance.depth === depth.value }"
            :aria-pressed="appearance.depth === depth.value"
            @click="update({ depth: depth.value })"
          >
            {{ depth.label }}
          </button>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-copy">
          <strong>Corners</strong>
          <span>Roundness of cards, rows and controls.</span>
        </div>
        <div class="segmented" role="group" aria-label="Corners">
          <button
            v-for="corner in corners"
            :key="corner.value"
            :class="{ active: appearance.corners === corner.value }"
            :aria-pressed="appearance.corners === corner.value"
            @click="update({ corners: corner.value })"
          >
            <span :class="['corner-glyph', `corner-${corner.value}`]" aria-hidden="true" />{{ corner.label }}
          </button>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-copy">
          <strong>Reduce motion</strong>
          <span>Turns off pulses, fades and slide transitions.</span>
        </div>
        <USwitch
          :model-value="appearance.motion === 'reduced'"
          aria-label="Reduce motion"
          @update:model-value="update({ motion: $event ? 'reduced' : 'full' })"
        />
      </div>
    </section>

    <div class="settings-footer">
      <span class="muted" role="status">
        {{
          state === 'saving'
            ? 'Saving…'
            : state === 'saved'
              ? 'Saved to your account'
              : state === 'error'
                ? 'Could not save; showing your saved settings'
                : 'Changes apply instantly'
        }}
      </span>
      <UButton variant="ghost" color="neutral" icon="i-lucide-rotate-ccw" @click="reset"
        >Reset to defaults</UButton
      >
    </div>
  </div>
</template>

<style>
/* Scheme gallery: each card previews its own palette, independent of the current theme. */
.scheme-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(176px, 1fr));
  gap: 12px;
}

.scheme-card {
  display: grid;
  gap: 8px;
  padding: 8px;
  text-align: left;
  cursor: pointer;
  background: var(--card-solid);
  border: 1px solid var(--line);
  border-radius: var(--radius-card);
  transition:
    border-color 0.15s ease-out,
    transform 0.15s ease-out,
    box-shadow 0.15s ease-out;
}

.scheme-card:hover {
  border-color: var(--selected-ring);
  transform: translateY(-1px);
}

.scheme-card.active {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--selected-ring);
}

.scheme-preview {
  display: flex;
  gap: 6px;
  height: 84px;
  padding: 7px;
  overflow: hidden;
  background: var(--pv-canvas);
  border-radius: calc(var(--radius-card) - 5px);
}

.scheme-preview-rail {
  display: grid;
  flex: 0 0 26%;
  gap: 5px;
  align-content: start;
  padding-top: 2px;
}

.scheme-preview-card {
  display: grid;
  flex: 1;
  gap: 5px;
  align-content: start;
  padding: 8px;
  background: var(--pv-surface);
  border-radius: 6px;
  box-shadow: inset 0 0 0 1px var(--pv-overlay);
}

.scheme-preview-dot {
  width: 10px;
  height: 10px;
  background: var(--pv-accent);
  border-radius: 3px;
}

.scheme-preview-bar,
.scheme-preview-line {
  height: 5px;
  background: var(--pv-muted);
  border-radius: 999px;
  opacity: 0.55;
}

.scheme-preview-bar.short {
  width: 60%;
}

.scheme-preview-line.ink {
  width: 75%;
  background: var(--pv-ink);
  opacity: 0.9;
}

.scheme-preview-pill {
  width: 38%;
  height: 9px;
  background: var(--pv-accent);
  border-radius: 999px;
}

.scheme-preview-palette {
  display: flex;
  gap: 3px;
  margin-top: 2px;
}

.scheme-preview-palette span {
  width: 7px;
  height: 7px;
  border-radius: 50%;
}

.scheme-label {
  display: grid;
  gap: 2px;
  padding: 0 2px 2px;
}

.scheme-label strong {
  display: flex;
  gap: 5px;
  align-items: center;
  font-size: 13px;
  font-weight: 600;
  color: var(--ui-text-highlighted);
}

.scheme-label strong .iconify {
  color: var(--accent);
}

.scheme-label span {
  font-size: 11px;
  line-height: 1.4;
  color: var(--muted);
}

.scheme-variants {
  justify-content: flex-start;
}

.scheme-source {
  display: inline-flex;
  gap: 4px;
  align-items: center;
  align-self: end;
  padding-bottom: 8px;
  margin-left: auto;
  font-size: 12px;
  color: var(--muted);
}

.scheme-source:hover {
  color: var(--accent);
}

/* Accent swatches show each colour as it will actually render. */
.accent-swatches {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
}

.accent-swatch {
  position: relative;
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  color: oklch(from var(--swatch) 25% min(c, 0.06) h);
  cursor: pointer;
  background: linear-gradient(
    135deg,
    oklch(from var(--swatch) 76% min(c, 0.16) h),
    oklch(from var(--swatch) 68% min(c, 0.15) calc(h + 30))
  );
  border-radius: 50%;
  box-shadow: inset 0 1px 0 rgb(255 255 255 / 30%);
  transition:
    transform 0.15s ease-out,
    box-shadow 0.15s ease-out;
}

.accent-swatch:hover {
  transform: scale(1.08);
}

.accent-swatch.active {
  box-shadow:
    0 0 0 2px var(--card-solid),
    0 0 0 4px oklch(from var(--swatch) 72% min(c, 0.16) h);
}

.accent-swatch.scheme {
  background: var(--swatch);
}

.accent-swatch.custom {
  background:
    radial-gradient(circle at center, var(--swatch) 42%, transparent 44%),
    conic-gradient(from 0deg, #f43f5e, #f59e0b, #84cc16, #10b981, #06b6d4, #6366f1, #d946ef, #f43f5e);
}

.accent-swatch.custom:focus-within {
  outline: 2px solid var(--accent);
  outline-offset: 3px;
}

.accent-divider {
  width: 1px;
  height: 22px;
  margin-inline: 2px;
  background: var(--line);
}

.range-control {
  display: flex;
  gap: 14px;
  align-items: center;
  width: min(100%, 420px);
}

.range-value {
  min-width: 40px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}

/* Font cards render in their own typeface so each choice previews itself. */
.font-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 10px;
}

.font-grid.reading {
  grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
}

.font-card {
  display: grid;
  gap: 3px;
  align-content: start;
  padding: 12px 14px;
  text-align: left;
  cursor: pointer;
  background: var(--card-solid);
  border: 1px solid var(--line);
  border-radius: var(--radius-row);
  transition:
    border-color 0.15s ease-out,
    box-shadow 0.15s ease-out;
}

.font-card:hover {
  border-color: var(--selected-ring);
}

.font-card.active {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--selected-ring);
}

.font-glyph {
  font-size: 30px;
  font-weight: 600;
  line-height: 1.15;
  color: var(--ui-text-highlighted);
  letter-spacing: -0.01em;
}

.font-card strong {
  display: flex;
  gap: 5px;
  align-items: center;
  font-size: 14px;
  font-weight: 600;
  color: var(--ui-text-highlighted);
}

.font-card strong .iconify {
  flex-shrink: 0;
  width: 14px;
  height: 14px;
  color: var(--accent);
}

.font-sample {
  font-size: 12px;
  color: var(--ui-text);
}

.font-note {
  margin-top: 2px;
  font-family: var(--font-sans);
  font-size: 11px;
  color: var(--muted);
}

.font-reading-sample {
  min-height: 3.3em;
  margin-bottom: 8px;
  font-size: var(--reading-size);
  line-height: 1.55;
  color: var(--ui-text-highlighted);
}

.corner-glyph {
  display: inline-block;
  width: 12px;
  height: 12px;
  margin-right: 6px;
  vertical-align: -1px;
  border: 1.5px solid currentColor;
  border-bottom: 0;
  border-left: 0;
}

.corner-rounded {
  border-top-right-radius: 8px;
}

.corner-soft {
  border-top-right-radius: 4px;
}

.corner-square {
  border-top-right-radius: 0;
}
</style>
