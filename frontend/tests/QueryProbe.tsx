// Test entry for state/query.ts.
import { mount, signal, Text, View } from 'nsh'
import { createQueryClient } from '../state/query'

const client = createQueryClient()
const store: Record<string, string[]> = { inbox: ['one'], other: [] }
let fetches = 0
const folder = signal('inbox')
const items = (name: string) => client.query(() => ['items', name === 'a' ? folder() : folder()], async ([, which]) => {
  fetches++
  if (which === 'broken') throw new Error('boom')
  return [...store[which as string]!]
})
const add = client.mutation(async (text: string) => { store.inbox!.push(text) }, { invalidates: () => [['items']] })

function Reader(props: { name: string }) {
  const query = items(props.name)
  return <Text>{query.error() ? 'error: ' + (query.error() as Error).message : `${props.name}: ${query.data()?.length ?? '-'} items, fetched ${fetches}`}</Text>
}

// Eviction: a client on a clock the probe moves, keeping two idle entries for at most 1 s.
let clock = 0
const cache = createQueryClient({ now: () => clock, gcTime: 1000, maxIdle: 2 })
const shown = signal('a')
const size = signal(0)
function Cached(props: { name: string }) {
  const query = cache.query(() => ['cached', props.name], async () => props.name.toUpperCase())
  return <Text>{'cached ' + props.name + ': ' + (query.data() ?? '-')}</Text>
}

// A write whose reload is slow: run resolves after the write, the reload continues behind it.
let release: () => void = () => {}
let slowCount = 1
const slow = client.query(() => ['slow'], () => new Promise<number>(resolve => {
  if (slowCount === 1) { resolve(slowCount); return }
  release = () => resolve(slowCount)
}))
const written = signal('')
const write = client.mutation(async () => { slowCount++ }, { invalidates: () => [['slow']] })

// An invalidation while a fetch is already in flight triggers a follow-up fetch when it finishes.
let releaseChain: () => void = () => {}
const chainFetches = signal(0)
let chainValue = 1
const chained = client.query(() => ['chained'], () => new Promise<number>(resolve => {
  const n = chainFetches() + 1
  chainFetches.set(n)
  if (n === 1) { releaseChain = () => resolve(1); return }
  resolve(chainValue)
}))

// A reload that returns equal data keeps the cached value, so a branch reading it is not rebuilt.
let sameVersion = 1
const sameFetches = signal(0)
const same = client.query(() => ['same'], async () => {
  sameFetches.set(sameFetches() + 1)
  return { version: sameVersion, rows: [{ id: 1 }, { id: 2 }] }
})
let sameBuilds = 0

function App() {
  return <View>
    <Reader name="a" />
    <Reader name="b" />
    <View role="button" accessibilityLabel="Add" onPress={() => add.run('two')}><Text>Add</Text></View>
    <View role="button" accessibilityLabel="Other key" onPress={() => folder.set('other')}><Text>Other key</Text></View>
    <View role="button" accessibilityLabel="Fail" onPress={() => folder.set('broken')}><Text>Fail</Text></View>

    {(() => { const name = shown(); return <Cached name={name} /> })()}
    {['b', 'c', 'd'].map(name => <View role="button" accessibilityLabel={'Show ' + name} onPress={() => shown.set(name)}><Text>{'Show ' + name}</Text></View>)}
    <View role="button" accessibilityLabel="Later" onPress={() => { clock += 2000; cache.collect() }}><Text>Later</Text></View>
    <View role="button" accessibilityLabel="Measure" onPress={() => size.set(cache.size())}><Text>Measure</Text></View>
    <Text>{'cache size: ' + size()}</Text>

    <Text>{'slow: ' + (slow.data() ?? '-') + (slow.fetching() ? ' (loading)' : '')}</Text>
    <View role="button" accessibilityLabel="Write" onPress={() => { written.set('writing'); void write.run(undefined).then(() => written.set('write done')) }}><Text>Write</Text></View>
    <View role="button" accessibilityLabel="Release" onPress={() => release()}><Text>Release</Text></View>
    <Text>{'write: ' + written()}</Text>

    <Text>{'chained: ' + (chained.data() ?? '-') + ' fetches:' + chainFetches()}</Text>
    <View role="button" accessibilityLabel="Invalidate chain" onPress={() => { chainValue = 2; void client.invalidate(['chained']) }}><Text>Invalidate chain</Text></View>
    <View role="button" accessibilityLabel="Release chain" onPress={() => releaseChain()}><Text>Release chain</Text></View>

    {(() => { const version = same.data()?.version; sameBuilds++; return <Text>{`same: v${version ?? '-'} built ${sameBuilds}`}</Text> })()}
    <Text>{'same fetches: ' + sameFetches()}</Text>
    <View role="button" accessibilityLabel="Reload same" onPress={() => void client.invalidate(['same'])}><Text>Reload same</Text></View>
    <View role="button" accessibilityLabel="Change same" onPress={() => { sameVersion = 2; void client.invalidate(['same']) }}><Text>Change same</Text></View>
  </View>
}

mount(App)
