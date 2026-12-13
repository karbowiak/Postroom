// Settings fixture routes: appearance configuration.
import type { Schemas } from '../../api/client'
import { FixtureError } from '../server/router'
import type { Routes } from '../server/router'
import type { FixtureStore } from '../store'
import type { SettingsContext } from './context'

type S = Schemas

export function appearanceRoutes(_store: FixtureStore, context: SettingsContext): Routes {
  const { s } = context
  return {
    'GET /api/configuration/appearance': () => s().appearance,
    'PATCH /api/configuration/appearance': ({ body }) => {
      const next = { ...s().appearance, ...(body as Partial<S['Appearance']>) }
      if (next.accent === 'custom' && !/^#[0-9a-fA-F]{6}$/.test(next.accentCustom ?? '')) throw new FixtureError(400, 'A custom accent needs a six-digit hex color.')
      if (next.accentCustom !== null && !/^#[0-9a-fA-F]{6}$/.test(next.accentCustom)) throw new FixtureError(400, 'Use a six-digit hex color.')
      if (!Number.isInteger(next.glow) || next.glow < 0 || next.glow > 100) throw new FixtureError(400, 'Glow is from 0 to 100.')
      if (!Number.isInteger(next.readingSize) || next.readingSize < 13 || next.readingSize > 20) throw new FixtureError(400, 'Reading size is from 13 to 20.')
      s().appearance = next
      return next
    },
  }
}
