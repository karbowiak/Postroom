// Settings fixture routes: tags.
import type { TagDefinition } from '../../api/types'
import { FixtureError } from '../server/router'
import type { Routes } from '../server/router'
import type { FixtureStore } from '../store'
import type { SettingsContext } from './context'

export function tagsRoutes(store: FixtureStore, context: SettingsContext): Routes {
  const { tag, checkTag } = context
  return {
    'POST /api/tags': ({ body }) => {
      const name = checkTag(body)
      const created: TagDefinition = {
        id: Math.max(0, ...store.mail.tags.map(t => t.id)) + 1, name, color: body.color,
        description: body.description?.trim() ?? '', bundle: body.bundle ?? false,
      }
      store.mail.tags.push(created)
      return created
    },
    'PUT /api/tags/{id}': ({ params, body }) => {
      const current = tag(params.id)
      const name = checkTag(body, params.id)
      Object.assign(current, { name, color: body.color, description: body.description?.trim() ?? current.description, bundle: body.bundle ?? current.bundle })
      // Applied tags on messages carry the name and color too.
      for (const message of store.mail.messages) {
        for (const applied of message.tags) if (applied.id === current.id) Object.assign(applied, { name, color: current.color, bundle: current.bundle })
      }
      return current
    },
    'DELETE /api/tags/{id}': ({ params }) => {
      tag(params.id)
      if (store.mail.messages.some(m => m.tags.some(t => t.id === params.id))) {
        throw new FixtureError(409, 'This tag is on messages. Remove it from them first.')
      }
      store.mail.tags = store.mail.tags.filter(t => t.id !== params.id)
      return { deleted: true, id: params.id }
    },
    'PUT /api/tags/order': ({ body }) => {
      const current = store.mail.tags.map(t => t.id)
      if (JSON.stringify(current) !== JSON.stringify(body.previousOrder)) throw new FixtureError(409, 'The tags changed elsewhere. Reload and try again.')
      if (body.order.length !== current.length || !current.every(x => body.order.includes(x))) throw new FixtureError(422, 'The order must list every tag once.')
      store.mail.tags = body.order.map(x => tag(x))
      return { tags: store.mail.tags }
    },
  }
}
