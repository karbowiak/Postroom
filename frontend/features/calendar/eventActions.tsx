// An event's right-click menu (desktops and the web) and action sheet (phones): open its card,
// open it for editing, delete it (one date or the series of a repeating event), after asking.
import type { ViewRef } from 'nsh/types'
import eyeIcon from '../../assets/icons/eye.svg'
import pencilIcon from '../../assets/icons/pencil.svg'
import moveIcon from '../../assets/icons/folder-input.svg'
import duplicateIcon from '../../assets/icons/copy-plus.svg'
import copyIcon from '../../assets/icons/copy.svg'
import pinIcon from '../../assets/icons/map-pin.svg'
import calendarIcon from '../../assets/icons/calendar.svg'
import trashIcon from '../../assets/icons/trash-2.svg'
import { eventTimeRange } from '../../data/calendar'
import type { CalendarEvent } from '../../data/calendar'
import { useWorkspace } from '../../state/workspace'
import { rowActions } from '../../ui/actions'

export function useEventActions(event: () => CalendarEvent, anchor: () => string, ref: () => ViewRef | undefined) {
  const { calendar, toasts } = useWorkspace()
  const copy = (text: string, title: string) => void toasts.copyText(text, { title, tone: 'neutral' })
  return rowActions(() => {
    const e = event()
    const title = e.summary || 'Untitled event'
    const writable = calendar.writable(e)
    // The calendars it can move to, by account when there are several (the reference's Move to).
    const targets = calendar.writableCalendars().filter(item => item.id !== e.calendarId)
    const accounts = [...new Set(targets.map(item => item.accountLabel))]
    const moveSections = accounts.map(account => ({
      heading: accounts.length > 1 ? account : undefined,
      actions: targets.filter(item => item.accountLabel === account).map(item => ({ id: 'move:' + item.id, label: item.name, icon: calendarIcon })),
    }))
    return {
      title,
      subtitle: `${eventTimeRange(e)} · ${e.calendar}`,
      testID: 'event-actions-' + e.id,
      groups: [
        [
          { id: 'open', label: 'Open', icon: eyeIcon, tone: 'primary' },
          { id: 'edit', label: writable ? 'Edit…' : 'Details…', icon: pencilIcon, tone: 'primary' },
          writable && targets.length > 0 && { id: 'move', label: 'Move to', icon: moveIcon, items: moveSections },
          // Floating times carry no zone, so a copy could not be written back faithfully.
          writable && { id: 'duplicate', label: 'Duplicate', icon: duplicateIcon, disabled: e.floating },
        ],
        [
          { id: 'copy-title', label: 'Copy title', icon: copyIcon },
          !!e.location && { id: 'copy-location', label: 'Copy location', icon: pinIcon },
        ],
        writable ? e.recurring ? [
          { id: 'delete-occurrence', label: 'Delete this occurrence', icon: trashIcon, destructive: true,
            confirm: { title: 'Delete this occurrence?', description: `${title}, ${eventTimeRange(e)}. Other dates of the series stay.`, label: 'Delete occurrence' } },
          { id: 'delete-series', label: 'Delete the whole series', icon: trashIcon, destructive: true,
            confirm: { title: 'Delete the whole series?', description: `Every date of ${title} is deleted.`, label: 'Delete series' } },
        ] : [
          { id: 'delete', label: 'Delete', icon: trashIcon, destructive: true,
            confirm: { title: 'Delete this event?', description: `${title}, ${eventTimeRange(e)}.`, label: 'Delete' } },
        ] : [],
      ],
      select: (id: string) => {
        if (id === 'open') calendar.peekAt(e, anchor(), ref())
        else if (id === 'edit') calendar.expand(e)
        else if (id.startsWith('move:')) {
          const target = targets.find(item => item.id === Number(id.slice(5)))
          if (target) void calendar.move(e, { id: target.id, name: target.name })
        }
        else if (id === 'duplicate') void calendar.save({ calendarId: e.calendarId, summary: `${title} (copy)`, location: e.location, description: e.description, allDay: e.allDay, start: e.start, end: e.end })
        else if (id === 'copy-title') copy(title, 'Title copied')
        else if (id === 'copy-location') copy(e.location ?? '', 'Location copied')
        else void calendar.remove(e, id === 'delete-occurrence')
      },
    }
  })
}
