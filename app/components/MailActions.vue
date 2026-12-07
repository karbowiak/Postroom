<script setup lang="ts">
import type { MailActionKind, MailMoveTarget } from '../../shared/mail'

type Tone = 'accent' | 'blue' | 'red' | 'orange' | 'cyan' | 'green' | 'yellow' | 'purple' | 'neutral'
type Action = { key: string; label: string; icon: string; tone: Tone; run: () => void }

const props = defineProps<{
  messageIds: number[]
  flags?: string[]
  folder?: string
  /** Where mail can move, per account. */
  targets: MailMoveTarget[]
  /** The account the messages are in, when it is one. */
  mailAccountId?: number
  busy?: boolean
  bulk?: boolean
  tags: { id: number; name: string; color: string }[]
  /** Reader-specific entries for the ⋯ menu, such as the text version or the sender's external content. */
  extraItems?: { label: string; icon: string; onSelect: () => void }[]
}>()
const emit = defineEmits<{
  action: [kind: MailActionKind, ids: number[], folder?: string, mailAccountId?: number]
  compose: [mode: 'reply' | 'reply-all' | 'forward']
  inspect: []
  changed: []
  suggest: []
}>()
const destination = ref('')
const moving = ref(false)
/** A narrow bar folds Move into More; the folder picker then opens as a sheet from the bottom. */
const movingSheet = ref(false)
const seen = computed(() => props.flags?.includes('\\Seen'))
const flagged = computed(() => props.flags?.includes('\\Flagged'))
const inJunk = computed(() => /junk|spam/i.test(props.folder || ''))
function act(kind: MailActionKind, folder?: string, accountId?: number) {
  emit('action', kind, props.messageIds, folder, accountId)
}

// Every action renders; container queries (below) fold less-used ones into "More" and drop labels
// as the bar narrows. CSS rather than a measurement, so the server already sends the right layout.

const replies = computed<Action[]>(() =>
  props.bulk
    ? []
    : [
        {
          key: 'reply',
          label: 'Reply',
          icon: 'i-lucide-reply',
          tone: 'accent',
          run: () => emit('compose', 'reply'),
        },
        {
          key: 'reply-all',
          label: 'Reply all',
          icon: 'i-lucide-reply-all',
          tone: 'accent',
          run: () => emit('compose', 'reply-all'),
        },
        {
          key: 'forward',
          label: 'Forward',
          icon: 'i-lucide-forward',
          tone: 'accent',
          run: () => emit('compose', 'forward'),
        },
      ],
)
const filing = computed<Action[]>(() => [
  {
    key: 'archive',
    label: 'Archive',
    icon: 'i-lucide-archive',
    tone: 'blue',
    run: () => act('archive'),
  },
  { key: 'trash', label: 'Trash', icon: 'i-lucide-trash-2', tone: 'red', run: () => act('trash') },
  {
    key: 'junk',
    label: inJunk.value ? 'Not junk' : 'Junk',
    icon: inJunk.value ? 'i-lucide-shield-check' : 'i-lucide-shield-alert',
    tone: 'orange',
    run: () => act(inJunk.value ? 'not-junk' : 'junk'),
  },
])
const readState = computed<Action[]>(() =>
  props.bulk
    ? [
        {
          key: 'read',
          label: 'Read',
          icon: 'i-lucide-mail-open',
          tone: 'green',
          run: () => act('read'),
        },
        {
          key: 'unread',
          label: 'Unread',
          icon: 'i-lucide-mail-plus',
          tone: 'green',
          run: () => act('unread'),
        },
      ]
    : [
        {
          key: 'read-state',
          label: seen.value ? 'Mark unread' : 'Mark read',
          icon: seen.value ? 'i-lucide-mail-plus' : 'i-lucide-mail-open',
          tone: 'green',
          run: () => act(seen.value ? 'unread' : 'read'),
        },
      ],
)
/** Less-used actions: icons at the right of the bar, or entries in "More" when space runs out. */
const secondary = computed<Action[]>(() => [
  ...(props.bulk
    ? [
        {
          key: 'flag',
          label: 'Flag',
          icon: 'i-lucide-flag',
          tone: 'yellow' as const,
          run: () => act('flag'),
        },
        {
          key: 'unflag',
          label: 'Remove flag',
          icon: 'i-lucide-flag-off',
          tone: 'yellow' as const,
          run: () => act('unflag'),
        },
      ]
    : [
        {
          key: 'flag',
          label: flagged.value ? 'Remove flag' : 'Flag',
          icon: flagged.value ? 'i-lucide-flag-off' : 'i-lucide-flag',
          tone: 'yellow' as const,
          run: () => act(flagged.value ? 'unflag' : 'flag'),
        },
      ]),
  {
    key: 'suggest',
    label: 'Suggest tags with AI',
    icon: 'i-lucide-sparkles',
    tone: 'purple',
    run: () => emit('suggest'),
  },
  ...(props.bulk
    ? []
    : [
        {
          key: 'inspect',
          label: 'Inspect message',
          icon: 'i-lucide-code-xml',
          tone: 'neutral' as const,
          run: () => emit('inspect'),
        },
      ]),
])
/** Shown only once the bar is too narrow: the actions that fold away, then the less-used ones. */
const moveAction = {
  label: 'Move to folder…',
  icon: 'i-lucide-folder-input',
  run: () => {
    movingSheet.value = true
  },
}
const overflow = computed(() => [
  ...[
    [...replies.value.slice(1), ...filing.value.slice(2), moveAction, ...readState.value],
    secondary.value,
  ].map(group => group.map(action => ({ label: action.label, icon: action.icon, onSelect: action.run }))),
  ...(props.extraItems?.length ? [props.extraItems] : []),
])

// Items carry the account and path together; the same path can exist in several accounts.
const separator = '\u0000'
type MoveItem = { type?: 'label'; label: string; value?: string }
const moveItems = computed<MoveItem[][]>(() =>
  props.targets.map(target => [
    ...(target.label ? [{ type: 'label' as const, label: target.label }] : []),
    ...target.folders
      .filter(path => path !== props.folder || (target.mailAccountId ?? 0) !== (props.mailAccountId ?? 0))
      .map(path => ({ label: path, value: `${target.mailAccountId ?? ''}${separator}${path}` })),
  ]),
)
function move() {
  if (!destination.value) return
  const [account, path] = destination.value.split(separator)
  act('move', path, account ? Number(account) : undefined)
  moving.value = false
  movingSheet.value = false
  destination.value = ''
}
</script>

<template>
  <div :class="['mail-actions', { bulk }]" role="group" aria-label="Mail actions">
    <div class="mail-actions-bar">
      <div v-if="replies.length" class="mail-action-group" role="group" aria-label="Reply">
        <UButton
          v-for="(action, index) in replies"
          :key="action.key"
          :icon="action.icon"
          :variant="index === 0 ? 'soft' : 'ghost'"
          :color="index === 0 ? 'primary' : 'neutral'"
          :class="['mail-action', index === 0 ? 'primary' : 'mail-action-collapsible']"
          :data-tone="action.tone"
          :title="action.label"
          :aria-label="action.label"
          :disabled="busy"
          @click="action.run"
          ><span class="mail-action-label">{{ action.label }}</span></UButton
        >
      </div>

      <div class="mail-action-group" role="group" aria-label="File and mark">
        <UButton
          v-for="(action, index) in filing"
          :key="action.key"
          :icon="action.icon"
          variant="ghost"
          color="neutral"
          :class="['mail-action', { 'mail-action-collapsible': index >= 2 }]"
          :data-tone="action.tone"
          :title="action.label"
          :aria-label="action.label"
          :disabled="busy"
          @click="action.run"
          ><span class="mail-action-label">{{ action.label }}</span></UButton
        >
        <UPopover v-model:open="moving">
          <UButton
            icon="i-lucide-folder-input"
            variant="ghost"
            color="neutral"
            class="mail-action mail-action-collapsible"
            data-tone="cyan"
            title="Move to folder"
            aria-label="Move to folder"
            :disabled="busy"
            ><span class="mail-action-label">Move</span></UButton
          >
          <template #content>
            <form class="mail-move-menu" @submit.prevent="move">
              <UFormField label="Move to">
                <USelectMenu
                  v-model="destination"
                  :items="moveItems"
                  value-key="value"
                  placeholder="Find a folder"
                  class="w-full"
                />
              </UFormField>
              <UButton type="submit" icon="i-lucide-folder-input" :disabled="!destination">
                Move {{ messageIds.length > 1 ? `${messageIds.length} messages` : 'message' }}
              </UButton>
            </form>
          </template>
        </UPopover>
        <UButton
          v-for="action in readState"
          :key="action.key"
          :icon="action.icon"
          variant="ghost"
          color="neutral"
          class="mail-action mail-action-collapsible"
          :data-tone="action.tone"
          :title="action.label"
          :aria-label="action.label"
          :disabled="busy"
          @click="action.run"
          ><span class="mail-action-label">{{ action.label }}</span></UButton
        >
      </div>

      <div class="mail-action-group mail-action-secondary" role="group" aria-label="More actions">
        <MailTagMenu :message-ids="messageIds" :tags="tags" @changed="emit('changed')" />
        <UButton
          v-for="action in secondary"
          :key="action.key"
          :icon="action.icon"
          variant="ghost"
          color="neutral"
          class="mail-action mail-action-collapsible"
          :data-tone="action.tone"
          :title="action.label"
          :aria-label="action.label"
          :disabled="busy"
          @click="action.run"
        />
        <UDropdownMenu :items="overflow" :content="{ align: 'end' }">
          <UButton
            icon="i-lucide-ellipsis"
            variant="ghost"
            color="neutral"
            class="mail-action mail-action-more"
            data-tone="neutral"
            title="More actions"
            aria-label="More actions"
            :disabled="busy"
          />
        </UDropdownMenu>
      </div>
    </div>
    <UDrawer v-model:open="movingSheet" title="Move to folder" :ui="{ content: 'postroom-sheet' }">
      <template #body>
        <form class="mail-move-menu" @submit.prevent="move">
          <UFormField label="Move to">
            <USelectMenu
              v-model="destination"
              :items="moveItems"
              value-key="value"
              placeholder="Find a folder"
              class="w-full"
            />
          </UFormField>
          <UButton type="submit" icon="i-lucide-folder-input" :disabled="!destination">
            Move {{ messageIds.length > 1 ? `${messageIds.length} messages` : 'message' }}
          </UButton>
        </form>
      </template>
    </UDrawer>
  </div>
</template>

<style>
.mail-actions {
  flex: 1;
  min-width: 0;
  container: mail-actions / inline-size;
}

.mail-actions-bar {
  display: flex;
  gap: 6px 12px;
  align-items: center;
}

.mail-action-group {
  display: flex;
  flex-shrink: 0;
  gap: 2px;
  align-items: center;
}

.mail-action-group + .mail-action-group {
  padding-left: 12px;
  border-left: 1px solid var(--line);
}

/* Less-used actions sit at the far right, just before message navigation. */
.mail-action-group.mail-action-secondary {
  padding-left: 0;
  margin-left: auto;
  border-left: 0;
}

.mail-action-more {
  display: none;
}

/*
 * The reader pane is often only 450–850px wide, so labels are a luxury: all of them when the bar
 * is wide, then just Reply, then none once even that would crowd the navigation. Narrower still,
 * the actions marked collapsible move into "More".
 */
@container mail-actions (width < 860px) {
  .mail-actions:not(.bulk) .mail-action:not(.primary) .mail-action-label {
    display: none;
  }
}

@container mail-actions (width < 700px) {
  .mail-actions.bulk .mail-action-label {
    display: none;
  }
}

/* Icon-only mode is denser so the bar fits narrow reader panes beside the navigation. */
@container mail-actions (width < 480px) {
  .mail-actions .mail-action-label {
    display: none;
  }

  .mail-actions-bar {
    gap: 6px;
  }

  .mail-actions .mail-action {
    padding-inline: 4px;
  }

  .mail-actions .mail-action-group + .mail-action-group {
    padding-left: 6px;
  }

  .mail-actions:not(.bulk) .mail-action-collapsible {
    display: none;
  }

  .mail-actions:not(.bulk) .mail-action-more {
    display: inline-flex;
  }
}

@container mail-actions (width < 420px) {
  .mail-actions.bulk .mail-action-collapsible {
    display: none;
  }

  .mail-actions.bulk .mail-action-more {
    display: inline-flex;
  }
}

/* Each action's icon carries its meaning colour from the scheme palette; hover tints the button. */
.mail-action {
  --tone: var(--muted);
}

.mail-action[data-tone='accent'] {
  --tone: var(--accent);
}

.mail-action[data-tone='blue'] {
  --tone: var(--c-blue, #3b82f6);
}

.mail-action[data-tone='red'] {
  --tone: var(--c-red, #ef4444);
}

.mail-action[data-tone='orange'] {
  --tone: var(--c-orange, #f97316);
}

.mail-action[data-tone='cyan'] {
  --tone: var(--c-cyan, #06b6d4);
}

.mail-action[data-tone='green'] {
  --tone: var(--c-green, #10b981);
}

.mail-action[data-tone='yellow'] {
  --tone: var(--c-yellow, #eab308);
}

.mail-action[data-tone='pink'] {
  --tone: var(--c-pink, #ec4899);
}

.mail-action[data-tone='purple'] {
  --tone: var(--c-purple, #8b5cf6);
}

.mail-action .iconify {
  color: var(--tone);
}

.mail-action:not(.primary):hover:not(:disabled) {
  color: var(--ui-text-highlighted);
  background: color-mix(in oklab, var(--tone) 14%, transparent);
}

.mail-move-menu {
  display: grid;
  gap: 14px;
  width: 300px;
  padding: 16px;
}

/* In the phone sheet the picker and its button use the full width. */
.postroom-sheet .mail-move-menu {
  width: auto;
  padding: 0 0 8px;
}

@media (width <= 760px) {
  .mail-actions {
    flex-wrap: wrap;
    gap: 6px 8px;
  }

  .mail-action-group + .mail-action-group {
    padding-left: 0;
    border-left: 0;
  }
}
</style>
