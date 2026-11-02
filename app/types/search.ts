export interface SearchTarget {
  view: 'mail' | 'calendar' | 'contacts'
  query?: string
  mode?: 'keyword' | 'semantic' | 'hybrid'
  id?: number | string
  folder?: string
  mailAccountId?: number
  date?: string
}
