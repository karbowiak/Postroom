// An empty day's or time slot's right-click menu (desktops and the web), the reference's day menu:
// a new event (at the slot's time in the time grid), a new all-day event, the day's agenda, today.
import plusIcon from '../../assets/icons/calendar-plus.svg'
import sunIcon from '../../assets/icons/sun.svg'
import listIcon from '../../assets/icons/list.svg'
import locateIcon from '../../assets/icons/locate.svg'
import { dayLabel } from '../../data/calendar'
import { useWorkspace } from '../../state/workspace'
import { rowActions } from '../../ui/actions'

export function useDayActions(day: () => string, time?: () => string | undefined) {
  const { calendar } = useWorkspace()
  return rowActions(() => ({
    title: dayLabel(day()),
    testID: 'day-actions-' + day(),
    groups: [
      [
        calendar.canCreate() && { id: 'new', label: time?.() ? `New event at ${time!()}` : 'New event', icon: plusIcon, tone: 'primary' },
        calendar.canCreate() && { id: 'new-all-day', label: 'New all-day event', icon: sunIcon },
      ],
      [
        { id: 'agenda', label: 'Show agenda', icon: listIcon },
        day() !== calendar.today() && { id: 'today', label: 'Go to today', icon: locateIcon },
      ],
    ],
    select: id => {
      if (id === 'new') calendar.create(day(), false, time?.())
      else if (id === 'new-all-day') calendar.create(day(), true)
      else if (id === 'agenda') calendar.selectDay(day())
      else calendar.goToday()
    },
  }))
}
