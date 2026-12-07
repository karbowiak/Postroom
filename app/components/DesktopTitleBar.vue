<script setup lang="ts">
import { useNative } from '../composables/useNative'

// Inline, the bar adds the window buttons to the workspace header, which is the drag region.
// Floating, it is a drag strip of its own above pages without that header, such as sign-in.
defineProps<{ floating?: boolean }>()
const { titleBar, windowControls } = useNative()
const maximized = ref(false)
const resizeEdges = [
  'North',
  'NorthEast',
  'East',
  'SouthEast',
  'South',
  'SouthWest',
  'West',
  'NorthWest',
] as const

async function refresh() {
  if (!windowControls) return
  maximized.value = await windowControls.isMaximized().catch(() => maximized.value)
  // Full screen hides the traffic lights, so the header drops the room it keeps for them.
  if (titleBar === 'macos') {
    const fullScreen = await windowControls.isFullscreen().catch(() => null)
    if (fullScreen !== null) document.documentElement.toggleAttribute('data-full-screen', fullScreen)
  }
}
// macOS reports full screen until its exit animation ends, after the last resize event.
let settle: ReturnType<typeof setTimeout> | undefined
function resized() {
  void refresh()
  clearTimeout(settle)
  settle = setTimeout(refresh, 1000)
}
onMounted(() => {
  void refresh()
  window.addEventListener('resize', resized)
})
onBeforeUnmount(() => {
  window.removeEventListener('resize', resized)
  clearTimeout(settle)
})

function toggleMaximize() {
  void windowControls
    ?.toggleMaximize()
    .then(refresh)
    .catch(() => {})
}
function resize(event: PointerEvent, edge: (typeof resizeEdges)[number]) {
  if (event.button === 0) void windowControls?.startResizing(edge).catch(() => {})
}
const maximizeLabel = computed(() => (maximized.value ? 'Restore' : 'Maximize'))
</script>

<template>
  <div :class="['desktop-title-bar', { floating }]" :data-tauri-drag-region="floating ? 'deep' : undefined">
    <ClientOnly>
      <div
        v-if="windowControls && titleBar !== 'macos'"
        :class="['window-controls', `window-controls-${titleBar}`]"
        role="group"
        aria-label="Window"
      >
        <button
          type="button"
          class="window-button"
          aria-label="Minimize"
          title="Minimize"
          @click="windowControls.minimize().catch(() => {})"
        >
          <UIcon name="i-lucide-minus" />
        </button>
        <button
          type="button"
          class="window-button"
          :aria-label="maximizeLabel"
          :title="maximizeLabel"
          @click="toggleMaximize"
        >
          <UIcon :name="maximized ? 'i-lucide-copy' : 'i-lucide-square'" class="window-maximize-icon" />
        </button>
        <button
          type="button"
          class="window-button window-close"
          aria-label="Close"
          title="Close"
          @click="windowControls.close().catch(() => {})"
        >
          <UIcon name="i-lucide-x" />
        </button>
      </div>
      <template v-if="titleBar === 'linux' && !maximized">
        <div
          v-for="edge in resizeEdges"
          :key="edge"
          :class="['window-resize', `window-resize-${edge.replace(/\B([A-Z])/g, '-$1').toLowerCase()}`]"
          aria-hidden="true"
          @pointerdown.prevent="resize($event, edge)"
        />
      </template>
    </ClientOnly>
  </div>
</template>

<style>
/* The desktop shell marks the document with data-title-bar before the first paint. */
.desktop-title-bar {
  display: none;
}

:root[data-title-bar] .desktop-title-bar.floating {
  position: fixed;
  inset: 0 0 auto;
  z-index: 40;
  display: block;
  height: 56px;
}

:root:is([data-title-bar='windows'], [data-title-bar='linux']) .desktop-title-bar:not(.floating) {
  display: contents;
}

/* Room for the traffic lights, which the shell centres in the 56 px bar, 18 px in. Full screen hides them. */
:root[data-title-bar='macos']:not([data-full-screen]) .topbar {
  padding-left: 86px;
}

:root[data-title-bar='windows'] .topbar {
  padding-right: calc(3 * 46px + 12px);
}

:root[data-title-bar='linux'] .topbar {
  padding-right: calc(3 * 24px + 2 * 12px + 26px);
}

:root:is([data-title-bar='windows'], [data-title-bar='linux']) .login-theme {
  top: 68px;
}

.window-controls {
  position: absolute;
  top: 0;
  right: 0;
  display: flex;
  align-items: center;
  height: min(100%, 56px);
}

.floating .window-controls {
  height: 100%;
}

.window-button {
  display: grid;
  place-items: center;
  color: var(--muted);
  cursor: default;
  transition:
    background var(--duration-fast) var(--ease-out),
    color var(--duration-fast) var(--ease-out);
}

.window-button:hover {
  color: var(--ui-text-highlighted);
}

.window-button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.window-maximize-icon {
  scale: 0.82;
}

/* Windows: flat caption buttons the full height of the bar, with a red close button. */
.window-controls-windows .window-button {
  width: 46px;
  height: 100%;
  font-size: var(--text-heading);
}

.window-controls-windows .window-button:hover {
  background: color-mix(in oklab, currentColor 9%, transparent);
}

.window-controls-windows .window-button:active {
  background: color-mix(in oklab, currentColor 6%, transparent);
}

.window-controls-windows .window-close:hover,
.window-controls-windows .window-close:active {
  color: #fff;
  background: #c42b1c;
}

.window-controls-windows .window-close:active {
  background: #c83c31;
}

/* Linux: round libadwaita-style buttons. */
.window-controls-linux {
  gap: 12px;
  padding-right: 14px;
}

.window-controls-linux .window-button {
  width: 24px;
  height: 24px;
  font-size: var(--text-body);
  color: var(--ui-text-highlighted);
  background: color-mix(in oklab, currentColor 10%, transparent);
  border-radius: 50%;
}

.window-controls-linux .window-button:hover {
  background: color-mix(in oklab, currentColor 15%, transparent);
}

.window-controls-linux .window-button:active {
  background: color-mix(in oklab, currentColor 30%, transparent);
}

.window-controls-linux .window-button:focus-visible {
  outline-offset: 1px;
}

.window-resize {
  position: fixed;
  z-index: 100;
}

.window-resize-north,
.window-resize-south {
  right: 10px;
  left: 10px;
  height: 4px;
  cursor: ns-resize;
}

.window-resize-east,
.window-resize-west {
  top: 10px;
  bottom: 10px;
  width: 4px;
  cursor: ew-resize;
}

.window-resize-north {
  top: 0;
}

.window-resize-south {
  bottom: 0;
}

.window-resize-east {
  right: 0;
}

.window-resize-west {
  left: 0;
}

.window-resize-north-east,
.window-resize-south-east,
.window-resize-south-west,
.window-resize-north-west {
  width: 10px;
  height: 10px;
}

.window-resize-north-east {
  top: 0;
  right: 0;
  cursor: nesw-resize;
}

.window-resize-south-east {
  right: 0;
  bottom: 0;
  cursor: nwse-resize;
}

.window-resize-south-west {
  bottom: 0;
  left: 0;
  cursor: nesw-resize;
}

.window-resize-north-west {
  top: 0;
  left: 0;
  cursor: nwse-resize;
}
</style>
