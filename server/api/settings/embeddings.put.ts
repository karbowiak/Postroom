import { z } from 'zod'
import { runAccountTask } from '../../lib/account-tasks'
import { embeddingSettingsSchema, saveEmbeddingSettings } from '../../lib/embedding-config'
import { embed } from '../../lib/embeddings'
export default defineEventHandler(async event => {
  const input = validateInput(
    z.object({ settings: embeddingSettingsSchema, rebuild: z.boolean().default(false) }),
    await readBody(event),
  )
  // Verify the selected model and vector dimensions before any destructive reset.
  if (input.settings.enabled) {
    await embed(['Synthetic embedding configuration test'], 'passage', input.settings)
  }
  try {
    const result = await saveEmbeddingSettings(input.settings, input.rebuild)
    event.waitUntil(runAccountTask('embeddings:process'))
    return result
  } catch (error) {
    throw createError({
      statusCode: 409,
      message: error instanceof Error ? error.message : 'Could not save embedding settings.',
    })
  }
})
