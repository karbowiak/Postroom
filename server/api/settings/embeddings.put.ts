import { z } from 'zod'
import { queueAccountJob } from '../../lib/background-jobs'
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
    const { resumed, ...result } = await saveEmbeddingSettings(input.settings, input.rebuild)
    if (resumed || result.queued > 0) await queueAccountJob('embeddings:process')
    return result
  } catch (error) {
    throw createError({
      statusCode: 409,
      message: error instanceof Error ? error.message : 'Could not save embedding settings.',
    })
  }
})
