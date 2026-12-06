/**
 * Calendars or address books in sections per account, like Apple Calendar. A single account gets one
 * untitled section, so its list shows no heading.
 */
export function collectionSections<T extends { accountId?: number | null; accountLabel?: string | null }>(
  items: T[],
) {
  const sections = new Map<string, { label: string; items: T[] }>()
  for (const item of items) {
    const key = String(item.accountId ?? '')
    if (!sections.has(key)) sections.set(key, { label: item.accountLabel || 'Other', items: [] })
    sections.get(key)!.items.push(item)
  }
  const list = [...sections.values()]
  return list.length > 1 ? list : list.map(section => ({ ...section, label: '' }))
}

export function sectionMenuItems<T extends { name: string }>(
  sections: { label?: string; items: T[] }[],
  icon: string,
  onSelect: (item: T) => void,
) {
  return sections.map(section => [
    ...(section.label ? [{ type: 'label' as const, label: section.label }] : []),
    ...section.items.map(item => ({ label: item.name, icon, onSelect: () => onSelect(item) })),
  ])
}
