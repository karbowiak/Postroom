/**
 * After the open message is archived, deleted or marked as junk, open the nearest message above it
 * in the list as it was shown, which is the newer one. After the top message nothing is above, so
 * the reader closes (undefined).
 */
export function nextMailAfterFiling(
  reader: { id: number; messageIds: number[] },
  currentIds: number[],
  moved: ReadonlySet<number>,
) {
  const remaining = new Set(currentIds)
  const index = reader.messageIds.indexOf(reader.id)
  if (index < 0) return undefined
  return reader.messageIds
    .slice(0, index)
    .reverse()
    .find(id => remaining.has(id) && !moved.has(id))
}
