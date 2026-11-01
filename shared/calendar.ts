/** A single event occurrence, shared by the local API and calendar views. */
export type CalendarEvent = {
  id: string
  objectId: number
  uid?: string
  calendar: string
  summary: string
  description: string
  location: string
  start: string
  end: string
  allDay: boolean
  floating: boolean
  timezone: string
  calendarId?: number
  recurring?: boolean
}
