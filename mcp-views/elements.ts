export const record = (value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
export const string = (value: unknown) => (typeof value === 'string' ? value : '')
export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
export const strings = (value: unknown) => list(value).map(string).filter(Boolean)

// All provider values enter the view through text nodes.
export function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  ...children: (Node | string)[]
) {
  const node = document.createElement(tag)
  node.className = className
  node.append(...children)
  return node
}

export function details(label: string, values: readonly string[]) {
  return values.length ? [element('p', 'meta', `${label} ${values.join(' · ')}`)] : []
}

export function resultList(
  data: Record<string, unknown>,
  field: string,
  empty: string,
  row: (item: Record<string, unknown>) => HTMLElement,
) {
  const items = list(data[field])
  if (!items.length) return [element('p', 'status', empty)]
  const rows = element('ul', 'results', ...items.map(item => row(record(item))))
  const count =
    typeof data.total === 'number' && data.total > items.length
      ? [element('p', 'status', `Showing ${items.length} of ${data.total}`)]
      : []
  return [rows, ...count]
}

export function formatDate(value: unknown) {
  const iso = string(value)
  const date = new Date(iso)
  if (Number.isNaN(+date)) return iso
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}
