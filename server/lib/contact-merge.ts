import { z } from 'zod'
import { createError } from 'h3'
import { digest } from './accounts'
import { davClient } from './dav'
import { inCollectionScope } from './groupware-accounts'
import { davDelete, davObject, davUpdate, type DavObjectRow } from './dav-write'
import { readDavObject } from './mcp-dav'
import { parseVcard, serializeVcard, decodeValue, setProperty, type VcardLine } from './vcard'
export const mergeSchema = z.object({
  targetId: z.number().int().positive(),
  sourceIds: z.array(z.number().int().positive()).min(1).max(20),
})
const singleton = new Set(['version', 'uid', 'fn', 'n', 'prodid', 'photo', 'bday', 'anniversary', 'gender'])
const signature = (line: VcardLine) =>
  JSON.stringify([line.name, Object.entries(line.params).sort(), line.value])
type MergeState = {
  lines: VcardLine[]
  conflicts: {
    property: string
    retained: string
    alternative: string
  }[]
  seen: Set<string>
}
function keepScalar(state: MergeState, source: VcardLine) {
  const existing = singleton.has(source.name)
    ? state.lines.find(line => line.name === source.name)
    : undefined
  if (!existing) return false
  if (!['version', 'uid', 'prodid'].includes(source.name) && existing.value !== source.value) {
    state.conflicts.push({
      property: source.name,
      retained: source.name === 'photo' ? '(primary photo)' : existing.value,
      alternative: source.name === 'photo' ? '(source photo)' : source.value,
    })
  }
  return true
}
function mergeCategories(lines: VcardLine[], source: VcardLine) {
  if (source.name !== 'categories') return false
  const category = lines.find(line => line.name === 'categories')
  if (!category) return false
  const values = [...new Set([...decodeValue(category.value, 'list'), ...decodeValue(source.value, 'list')])]
  category.value = values
    .map(value => value.replace(/\\/g, '\\\\').replace(/[,;]/g, match => `\\${match}`))
    .join(',')
  delete category.raw
  return true
}
function appendMerged(state: MergeState, source: VcardLine, groups: Map<string, string>, index: number) {
  if (source.name === 'rev' || keepScalar(state, source) || mergeCategories(state.lines, source)) return
  const key = signature(source)
  if (!source.group && state.seen.has(key)) return
  let group = ''
  if (source.group) {
    group = groups.get(source.group) || `postroommerge${index + 1}-${source.group}`
    if (!groups.has(source.group)) {
      while (state.lines.some(line => line.group === group)) group += '-copy'
      groups.set(source.group, group)
    }
  }
  const copied = { ...source, group }
  delete copied.raw
  state.lines.push(copied)
  state.seen.add(key)
}
/** Keep primary identity/scalar conflicts; union the remaining lossless properties. */
export function mergedVcard(primary: string, sources: string[]) {
  const lines = parseVcard(primary)
  const version = lines.find(line => line.name === 'version')?.value
  if (sources.some(data => parseVcard(data).find(line => line.name === 'version')?.value !== version)) {
    throw createError({
      statusCode: 409,
      message:
        'Contacts use different vCard versions. Normalize them with a reviewed contacts_object_put edit before merging; automatic conversion could lose fields.',
    })
  }
  const state: MergeState = { lines, conflicts: [], seen: new Set(lines.map(signature)) }
  for (const [index, data] of sources.entries()) {
    const groups = new Map<string, string>()
    for (const source of parseVcard(data)) appendMerged(state, source, groups, index)
  }
  return { data: serializeVcard(lines), conflicts: state.conflicts }
}
export async function previewContactMerge(input: z.infer<typeof mergeSchema>) {
  const ids = [input.targetId, ...input.sourceIds]
  if (new Set(ids).size !== ids.length) {
    throw createError({
      statusCode: 400,
      message: 'Choose distinct contacts; the target cannot also be a source.',
    })
  }
  const rows = await Promise.all(ids.map(async id => await davObject(id, 'contacts')))
  if (rows.some(row => !row.etag)) {
    throw createError({
      statusCode: 409,
      message: 'Synchronize contacts first; every contact needs a server ETag.',
    })
  }
  const merged = mergedVcard(
    rows[0]!.data,
    rows.slice(1).map(row => row.data),
  )
  const planHash = digest(JSON.stringify([ids, rows.map(row => [row.etag, row.data]), merged.data]))
  return {
    targetId: input.targetId,
    sourceIds: input.sourceIds,
    planHash,
    versions: rows.map(row => ({ id: row.id, etag: row.etag })),
    ...merged,
    warning:
      'Primary identity and conflicting scalar properties are retained. Review conflicts before choosing to delete sources. Saving and source deletion are separate DAV operations; partial completion is reported.',
  }
}
async function checkRemote(rows: DavObjectRow[]) {
  for (const row of rows) {
    // Contacts may come from different accounts; each is checked with its own.
    const [remote] = await inCollectionScope(row.collection_id, async () =>
      (await davClient('carddav')).fetchVCards({
        addressBook: { url: row.collection_url },
        objectUrls: [row.url],
      }),
    )
    if (!remote || remote.etag !== row.etag) {
      throw createError({
        statusCode: 409,
        message: 'A merge contact changed in Nextcloud. Synchronize and preview again.',
      })
    }
  }
}
export async function mergeContacts(
  input: z.infer<typeof mergeSchema> & {
    planHash: string
    deleteSources: boolean
  },
) {
  const plan = await previewContactMerge(input)
  if (plan.planHash !== input.planHash) {
    throw createError({
      statusCode: 409,
      message: 'The merge preview is stale. Preview and approve it again.',
    })
  }
  if (input.deleteSources && plan.conflicts.length) {
    throw createError({
      statusCode: 409,
      message:
        'Source deletion would lose conflicting scalar fields. Merge without deleting sources, resolve conflicts, then delete explicitly.',
    })
  }
  const rows = await Promise.all(
    [input.targetId, ...input.sourceIds].map(async id => await davObject(id, 'contacts')),
  )
  await checkRemote(rows)
  const saved = parseVcard(plan.data)
  setProperty(saved, 'rev', new Date().toISOString().replace(/[-:]|\.\d+/g, ''))
  await davUpdate('contacts', rows[0]!, serializeVcard(saved))
  const deletedIds: number[] = []
  const failures: {
    id: number
    error: string
  }[] = []
  if (input.deleteSources) {
    for (const row of rows.slice(1)) {
      try {
        await davDelete('contacts', row)
        deletedIds.push(row.id)
      } catch {
        failures.push({
          id: row.id,
          error: 'Source was retained because its conditional delete failed. Read it again before retrying.',
        })
      }
    }
  }
  return {
    target: await readDavObject('contacts', input.targetId),
    deletedIds,
    retainedSourceIds: input.sourceIds.filter(id => !deletedIds.includes(id)),
    failures,
  }
}
