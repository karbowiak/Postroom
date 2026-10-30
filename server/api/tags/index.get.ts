import { listTags, serverKeywords } from '../../lib/tags'
import { classificationStatus } from '../../lib/ai'
export default defineEventHandler(() => ({
  tags: listTags(),
  serverKeywords: serverKeywords(),
  classification: classificationStatus(),
}))
