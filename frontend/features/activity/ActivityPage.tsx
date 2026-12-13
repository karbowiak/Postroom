// The Activity view, ported from the reference's ActivityView.vue with MailWriteActivity,
// QueueFeed and QueuedWork: Sync now, stat tiles, recent runs, mail actions, background jobs and
// queued work. Data: GET /api/status, /api/queue (every kind, and `scope=sync` for Recent runs),
// /api/ai/work, /api/ai/usage/summary, /api/messages?review=true and /api/actions.
import { computed, signal, View, windowSize } from 'nsh'
import { Text } from '../../ui/text'
import type { ImageAsset } from 'nsh/types'
import brainIcon from '../../assets/icons/brain-circuit.svg'
import checkIcon from '../../assets/icons/circle-check.svg'
import dotIcon from '../../assets/icons/circle-dot.svg'
import alertIcon from '../../assets/icons/circle-alert.svg'
import clockIcon from '../../assets/icons/clock.svg'
import cloudIcon from '../../assets/icons/cloud.svg'
import coffeeIcon from '../../assets/icons/coffee.svg'
import historyIcon from '../../assets/icons/history.svg'
import layersIcon from '../../assets/icons/layers.svg'
import listChecks from '../../assets/icons/list-checks.svg'
import loaderIcon from '../../assets/icons/loader-circle.svg'
import mailIcon from '../../assets/icons/mail.svg'
import pointerIcon from '../../assets/icons/mouse-pointer-click.svg'
import receiptIcon from '../../assets/icons/receipt.svg'
import refreshIcon from '../../assets/icons/refresh-cw.svg'
import retryIcon from '../../assets/icons/rotate-ccw.svg'
import sparklesIcon from '../../assets/icons/sparkles.svg'
import bellIcon from '../../assets/icons/bell.svg'
import tagsIcon from '../../assets/icons/tags.svg'
import inboxIcon from '../../assets/icons/inbox.svg'
import sendIcon from '../../assets/icons/send.svg'
import type { Schemas } from '../../api/client'
import {
  ACTIVITY_PREVIEW, actionLabel, activePhase, collapse, JOBS_PREVIEW, jobDetail, jobLook, jobPhase, jobWhen,
  percent, phaseLabel, phaseTone, problemSubject, queueTotals, runDetail, runLabel, runStatus, spend,
  toneColor, usesRemoteAi, workCounts, workLabels, workPending, workWhen,
} from '../../data/activity'
import { dayTime, formatCount, plural, relativeTime, shortTime } from '../../data/format'
import type { JobPhase, QueueJob, SyncRun } from '../../data/activity'
import { useWorkspace } from '../../state/workspace'
import { Alert, Button } from '../../ui/controls'
import { Icon } from '../../ui/primitives'
import { isPhone, tokenColor } from '../../ui/theme'
import { Card, CardTitle, Dashboard } from '../../ui/dashboard'
import { ComposerContext } from '../../state/composer'
import { RowTime, RunRow, ShowMore, StatCard } from './rows'
import { lookClass } from '../../ui/look'

const narrowTiles = computed(() => windowSize().width < 340)
const twoColumns = computed(() => windowSize().width > 1000)

const phaseIcon: Record<JobPhase, ImageAsset> = {
  running: loaderIcon, retrying: retryIcon, queued: clockIcon, done: checkIcon, failed: alertIcon, cancelled: alertIcon,
}

function Header() {
  const { activity } = useWorkspace()
  return <View class={(isPhone() ? 'gap-3' : 'flex-row items-end justify-between gap-4') + ' px-0.5 pt-1 pb-1.5'}>
    <View class="gap-1 shrink">
      <Text role="header" class="text-hero font-semibold text-foreground-strong">Activity</Text>
      <Text class="text-small text-muted-foreground">Background sync and indexing, updated live as work completes.</Text>
    </View>
    <Button testID="sync-now" icon={refreshIcon} label="Sync now" variant="soft" tone="neutral" size="lg" loading={activity.syncing()}
      accessibilityLabel="Sync now" class="self-start tablet:self-end" press={() => void activity.syncNow()} />
  </View>
}

function Tiles() {
  const { activity, navigatePath } = useWorkspace()
  const status = () => activity.status.data()
  const embed = () => status()?.embeddings.queue
  const embedTotal = () => { const q = embed(); return q ? q.done + q.running + q.queued + q.retry + q.failed : 0 }
  const service = () => activity.latestService()
  const groupwareDetail = () => {
    const groupware = status()?.groupware
    if (!groupware?.configured) return 'Not connected'
    const latest = service()
    if (!latest?.lastAttemptAt) return 'Waiting for the first sync'
    return `Last sync ${dayTime(latest.lastAttemptAt)} · ${latest.lastSyncFailed ? 'failed' : 'success'}`
  }
  const usage = () => activity.usage.data()
  const remote = () => !!usage() && usesRemoteAi(usage()!)
  /** The reference's value: 30-day spend for remote models, Local otherwise. A cost nobody reported stays a dash. */
  const spendValue = () => !remote() ? 'Local' : spend(usage()!.month.cost)
  const usageDetail = () => {
    const { day, month } = usage()!
    const today = !remote() ? ''
      : month.cost == null ? 'Cost not reported'
        : day.cost == null ? 'No cost reported today' : `${spend(day.cost)} today`
    return [today, plural(month.requests, 'request'), month.failed ? `${formatCount(month.failed)} failed` : ''].filter(Boolean).join(' · ')
  }
  return <View testID="activity-tiles" class="gap-3" style={{ display: 'grid', gridTemplateColumns: narrowTiles() ? 'minmax(0, 1fr)' : 'repeat(auto-fit, minmax(160px, 1fr))' } as never}>
    <StatCard testID="tile-mail" icon={mailIcon} tone="emerald" label="Mail index" value={formatCount(status()?.mail.indexedMessages)}
      detail={`of ${plural(status()?.mail.remoteMessages ?? 0, 'message')} on the server`}
      progress={percent(status()?.mail.indexedMessages ?? 0, status()?.mail.remoteMessages ?? 0)} />
    <StatCard testID="tile-semantic" icon={brainIcon} tone="blue" label="Semantic index" value={`${percent(embed()?.done ?? 0, embedTotal())}%`}
      detail={`${formatCount(embed()?.done)} embedded · ${formatCount((embed()?.queued ?? 0) + (embed()?.running ?? 0) + (embed()?.retry ?? 0))} waiting`}
      progress={percent(embed()?.done ?? 0, embedTotal())} />
    <StatCard testID="tile-groupware" icon={cloudIcon} tone="sky" label="Groupware" value={formatCount(status()?.groupware.objects)} detail={groupwareDetail()} />
    <StatCard testID="tile-review" icon={sparklesIcon} tone="amber" label="Needs review" value={formatCount(activity.review.data()?.total)}
      detail="AI tag suggestions waiting for you" press={() => navigatePath('/mail/review')} />
    {usage()?.month.requests ? <StatCard testID="tile-ai" icon={receiptIcon} tone="violet" label="AI spend · 30 days" value={spendValue()}
      detail={usageDetail()} press={() => navigatePath('/settings/ai-usage')} /> : null}
  </View>
}

const runTone: Record<JobPhase, string> = { running: 'sky', retrying: 'amber', queued: 'neutral', done: 'emerald', failed: 'rose', cancelled: 'neutral' }
const runIcon: Record<JobPhase, ImageAsset> = { ...phaseIcon, retrying: dotIcon }

function RecentRuns() {
  const { activity, now } = useWorkspace()
  const open = signal(false)
  // Identical consecutive runs (same source and outcome) read as one line with a count.
  const groups = computed(() => collapse(activity.runs(), (run: SyncRun) => `${run.source}|${run.phase}|${run.outcome ?? ''}`))
  const visible = () => open() ? groups() : groups().slice(0, ACTIVITY_PREVIEW)
  return <Card testID="recent-runs">
    <CardTitle icon={historyIcon} title="Recent runs" />
    {activity.syncQueue.error() && !activity.syncQueue.data()
      ? <Alert tone="error" title="Could not load recent runs" actions={<Button label="Retry" variant="soft" size="xs" press={() => void activity.syncQueue.refetch()} />} />
      : activity.syncQueue.loading()
        ? <Text class="text-small text-muted-foreground">Loading runs…</Text>
        : groups().length ? <View>
      {visible().map((group, index) => <RunRow testID={'run-' + group.item.id} first={index === 0} icon={runIcon[group.item.phase]}
        tone={runStatus(group.item)?.tone ?? runTone[group.item.phase]}
        name={group.item.source} status={runStatus(group.item)?.label ?? runLabel[group.item.phase] ?? phaseLabel[group.item.phase]}
        detail={runDetail(group.items) || undefined}
        end={group.item.at ? <RowTime text={shortTime(group.item.at, now())} /> : null} />)}
    </View> : activity.syncQueue.data()
      ? <View class="items-center gap-1.5 py-6">
        <Icon src={historyIcon} size={22} />
        <Text class="text-body font-semibold text-foreground-strong">No runs yet</Text>
        <Text class="text-small text-muted-foreground">Use Sync now above to start the first run.</Text>
      </View>
      : null}
    <View class="flex-row flex-wrap items-center gap-2">
      {groups().length > ACTIVITY_PREVIEW ? <ShowMore testID="runs-more" open={open()} hidden={groups().length - ACTIVITY_PREVIEW} toggle={() => open.set(!open())} /> : null}
      {/* Once every loaded run shows, older sync history comes a page at a time (GET /api/queue `scope=sync`, `beforeId`). */}
      {(open() || groups().length <= ACTIVITY_PREVIEW) && activity.hasOlderRuns()
        ? <Button testID="runs-older" icon={historyIcon} label="Show older runs" variant="ghost" tone="neutral" size="xs" class="mt-1"
          loading={activity.loadingOlder()} press={() => { open.set(true); void activity.loadOlderRuns() }} />
        : null}
    </View>
  </Card>
}

/**
 * The reference's Outbox card in MailWriteActivity: drafts that left Drafts but are not sent yet.
 * An uncertain delivery is not retried and asks to be checked. The subject opens the draft.
 */
function Outbox() {
  const { activity } = useWorkspace()
  const composer = ComposerContext()
  const rows = () => (activity.outbox.data()?.messages ?? []).filter(row => row.kind === 'outbox' && row.state !== 'draft' && row.state !== 'sent')
  return <>{rows().length ? <Card testID="activity-outbox">
    <CardTitle icon={sendIcon} title="Outbox" />
    <View>
      {rows().map((row, index) => row.kind === 'outbox' ? <RunRow testID={'outbox-' + row.draftId} first={index === 0} icon={sendIcon} tone="amber"
        name={row.subject || '(No subject)'} press={composer ? () => void composer.edit(row.draftId) : undefined}
        status={row.state === 'uncertain' ? 'Check delivery' : capital(row.state)}
        detail={row.state === 'uncertain' ? 'Will not retry' : row.error || undefined} /> : null)}
    </View>
  </Card> : null}</>
}

type HistoryItem = Schemas['MailActionHistoryItem']
const actionTone = (action: HistoryItem) => action.undoneBy ? 'neutral' : action.state === 'done' ? 'emerald' : action.state === 'failed' ? 'rose' : 'amber'
const undoable = (action: HistoryItem) => !action.undoneBy && (action.state === 'done' || action.state === 'partial')

function MailActions() {
  const { activity, now } = useWorkspace()
  const open = signal(false)
  const actions = () => activity.actions.data()?.actions ?? []
  // Repeated identical actions (say, marking messages read one by one) fold into one line.
  const groups = computed(() => collapse(actions(), action => [action.kind, action.folder, action.undoneBy ? 'undone' : action.state, action.error].join('|')))
  const visible = () => open() ? groups() : groups().slice(0, ACTIVITY_PREVIEW)
  const count = (items: HistoryItem[]) => items.reduce((sum, action) => sum + (action.count || 0), 0)
  const feedback = () => activity.actionError() || (activity.actions.error() ? 'Could not load mail activity.' : '')
  return <Card testID="mail-actions">
    <CardTitle icon={pointerIcon} title="Mail actions" />
    {feedback() ? <Alert tone="error" title={feedback()} class="mb-2" /> : null}
    {activity.actions.data() && !actions().length ? <Text class="text-small text-muted-foreground">Read state, moves and flags will appear here.</Text> : null}
    <View>
      {visible().map((group, index) => <RunRow testID={'action-' + group.item.id} first={index === 0} icon={mailIcon} tone={actionTone(group.item)}
        name={actionLabel(group.item.kind, group.item.folder)} status={group.item.undoneBy ? 'Undone' : capital(group.item.state)}
        detail={(group.items.length > 1 ? `×${group.items.length} · ` : '') + plural(count(group.items), 'message')}
        error={group.item.error ?? undefined}
        end={<View class="flex-row items-center gap-1.5">
          {undoable(group.item) ? <Button testID={'undo-' + group.item.id} label="Undo" variant="ghost" tone="neutral" size="xs" disabled={activity.undoing()}
            accessibilityLabel={group.items.length > 1 ? 'Undo the latest of these' : 'Undo'} press={() => void activity.undoAction(group.item.id)} /> : null}
          <RowTime text={shortTime(group.item.createdAt, now())} />
        </View>} />)}
    </View>
    {groups().length > ACTIVITY_PREVIEW ? <ShowMore testID="actions-more" open={open()} hidden={groups().length - ACTIVITY_PREVIEW} toggle={() => open.set(!open())} /> : null}
  </Card>
}


const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

function JobRow(props: { job: QueueJob; first: boolean }) {
  const { now } = useWorkspace()
  const phase = () => jobPhase(props.job)
  return <RunRow testID={'job-' + props.job.id} first={props.first} icon={phaseIcon[phase()]} tone={phaseTone[phase()]!}
    name={jobLook(props.job.kind).label} status={phaseLabel[phase()]} detail={jobDetail(props.job) || undefined}
    end={<RowTime text={jobWhen(props.job, now())} />} />
}

function BackgroundJobs() {
  const { activity } = useWorkspace()
  const open = signal(false)
  const active = computed(() => activity.jobs().filter(job => activePhase(jobPhase(job))))
  const finished = computed(() => activity.jobs().filter(job => !activePhase(jobPhase(job))))
  const recent = () => open() ? finished() : finished().slice(0, JOBS_PREVIEW)
  const totals = computed(() => queueTotals(activity.queue.data()?.counts ?? []))
  return <Card testID="background-jobs">
    <CardTitle icon={listChecks} title="Background jobs" trailing={activity.queue.data() ? <Text class="text-meta text-muted-foreground">
      {`${formatCount(totals().done)} done`}{totals().failed ? <Text class="text-meta text-c-red">{` · ${formatCount(totals().failed)} failed`}</Text> : null}
    </Text> : null} />
    {activity.queue.error() && !activity.queue.data()
      ? <Alert tone="error" title="Could not load background jobs" actions={<Button label="Retry" variant="soft" size="xs" press={() => void activity.queue.refetch()} />} />
      : activity.queue.loading()
        ? <Text class="text-small text-muted-foreground">Loading jobs…</Text>
        : active().length
      ? <View>{active().map((job, index) => <JobRow job={job} first={index === 0} />)}</View>
      : activity.queue.data()
        ? <View class="flex-row items-center gap-2 py-2.5">
          <Icon src={coffeeIcon} size={15} />
          <Text class="text-small text-muted-foreground">Nothing running or waiting. The scheduler checks every minute.</Text>
        </View>
        : null}
    {recent().length ? <>
      <Text role="header" class="mt-3.5 mb-0.5 text-label font-semibold uppercase tracking-[0.06em] text-muted-foreground">Recently finished</Text>
      <View>{recent().map((job, index) => <JobRow job={job} first={index === 0} />)}</View>
    </> : null}
    {finished().length > JOBS_PREVIEW ? <ShowMore testID="jobs-more" open={open()} hidden={finished().length - JOBS_PREVIEW} toggle={() => open.set(!open())} /> : null}
  </Card>
}

// The reference's QueuedWork looks: AI tagging amber, mirroring violet, notifications sky, highlights amber.
const workLook: Record<Schemas['Kind'], { icon: ImageAsset; tone: string }> = {
  embed: { icon: brainIcon, tone: 'blue' }, classify: { icon: sparklesIcon, tone: 'amber' },
  keyword: { icon: tagsIcon, tone: 'violet' }, mirror: { icon: sendIcon, tone: 'sky' },
  notify: { icon: bellIcon, tone: 'sky' }, highlight: { icon: inboxIcon, tone: 'amber' },
}

const segments = [
  { key: 'running', tone: 'c-cyan' }, { key: 'queued', tone: 'muted-foreground' },
  { key: 'retrying', tone: 'c-yellow' }, { key: 'failed', tone: 'c-pink' },
  { key: 'uncertain', tone: 'c-orange' },
] as const

function QueuedWork() {
  const { activity, now } = useWorkspace()
  const work = computed(() => activity.work.data() ?? [])
  const busy = computed(() => work().reduce((sum, item) => sum + workPending(item), 0))
  const failed = computed(() => work().reduce((sum, item) => sum + item.failed, 0))
  const paused = () => activity.status.data()?.embeddings.enabled === false
  return <Card testID="queued-work">
    <CardTitle icon={layersIcon} title="Queued work" trailing={activity.work.data() ? <Text class="text-meta text-muted-foreground">
      {busy() ? `${formatCount(busy())} in progress` : 'All caught up'}{failed() ? <Text class="text-meta text-c-red">{` · ${formatCount(failed())} failed`}</Text> : null}
    </Text> : null} />
    {activity.work.error() && !activity.work.data()
      ? <Alert tone="error" title="Could not load queued work" actions={<Button label="Retry" variant="soft" size="xs" press={() => void activity.work.refetch()} />} />
      : activity.work.loading()
        ? <Text class="text-small text-muted-foreground">Loading work…</Text>
        : <View class="gap-[18px]">
      {work().map(item => <View testID={'work-' + item.kind} class="gap-2">
        <View class="flex-row items-center gap-2">
          <Icon src={workLook[item.kind].icon} size={15} color={tokenColor(toneColor[workLook[item.kind].tone] ?? workLook[item.kind].tone)} />
          <Text class="text-small font-semibold text-foreground-strong">{workLabels[item.kind]}</Text>
          <View class="flex-1" />
          <Text class="text-meta text-muted-foreground">{workWhen(item, now(), paused())}</Text>
        </View>
        <View role="progressbar" accessibilityLabel={`${workLabels[item.kind]} progress`} class="flex-row gap-0.5 h-2.5 rounded-full overflow-hidden bg-muted">
          {segments.map(segment => item[segment.key] ? <View class={`h-full bg-${segment.tone}`} style={{ flexGrow: item[segment.key], flexBasis: 0 }} /> : null)}
        </View>
        <Text class="text-meta text-muted-foreground tabular-nums">{workCounts(item)}</Text>
        {item.problems?.length ? <View class={lookClass("gap-1 rounded-row bg-muted px-2.5 py-2")}>
          {item.problems.map(problem => <View class="flex-row items-center gap-2">
            <Icon src={problem.state === 'failed' ? alertIcon : retryIcon} size={13} color={tokenColor(problem.state === 'failed' ? 'c-pink' : 'c-yellow')} />
            <Text class="flex-1 min-w-0 truncate text-meta text-foreground">{problemSubject(problem) + ' · '}<Text class="text-meta text-c-red">{problem.error}</Text></Text>
            <Text class="text-meta text-muted-foreground">{problem.retryAt ? `retry ${relativeTime(problem.retryAt, now(), '—')}` : `${problem.attempts}× · ${relativeTime(problem.updatedAt, now(), '—')}`}</Text>
          </View>)}
        </View> : null}
        {(item.kind === 'embed' || item.kind === 'highlight') && item.failed ? <Button testID={'retry-' + item.kind} icon={retryIcon} label={`Retry ${formatCount(item.failed)} failed`} variant="soft" size="xs"
          loading={activity.retrying()} class="self-start" press={() => void activity.retryWork(item.kind as Schemas['AiKind'])} /> : null}
        {item.kind === 'classify' && item.failed ? <Button testID={'retry-' + item.kind} icon={retryIcon} label={`Retry ${formatCount(item.failed)} failed`} variant="soft" size="xs"
          loading={activity.retryingAi()} class="self-start" press={() => void activity.retryTagging()} /> : null}
      </View>)}
    </View>}
  </Card>
}

export function ActivityPage() {
  return <Dashboard testID="activity-page">
    <Header />
    <Tiles />
    <View class="gap-3" style={{ display: 'grid', gridTemplateColumns: twoColumns() ? 'minmax(0, 1.4fr) minmax(300px, 1fr)' : 'minmax(0, 1fr)', alignItems: 'start' } as never}>
      <View class="min-w-0 gap-3">
        <RecentRuns />
        <Outbox />
        <MailActions />
      </View>
      <View class="min-w-0 gap-3">
        <BackgroundJobs />
        <QueuedWork />
      </View>
    </View>
  </Dashboard>
}
