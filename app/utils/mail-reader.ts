/** Prefer the following message, then a newly visible page item, then the previous one. */
export function nextMailAfterFiling(
  reader: { id: number; messageIds: number[] },
  currentIds: number[],
  moved: ReadonlySet<number>,
  previousPage: boolean,
) {
  const remaining = new Set(currentIds)
  const available = (id: number) => remaining.has(id) && !moved.has(id)
  const index = reader.messageIds.indexOf(reader.id)
  const following = index < 0 ? reader.messageIds : reader.messageIds.slice(index + 1)
  const next = following.find(available)
  if (next !== undefined) return next

  const previous = index < 0 ? undefined : reader.messageIds.slice(0, index).reverse().find(available)
  const eligible = (id: number) => id !== reader.id && !moved.has(id)
  if (previousPage) return previous ?? [...currentIds].reverse().find(eligible)

  const anchor = previous === undefined ? -1 : currentIds.indexOf(previous)
  return currentIds.slice(anchor + 1).find(eligible) ?? previous ?? currentIds.find(eligible)
}
