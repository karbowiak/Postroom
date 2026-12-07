import { listTags, serverKeywords } from '../../lib/tags'
import { classificationStatus } from '../../lib/ai'
import { keywordStatus } from '../../lib/mail-keywords'
export default defineEventHandler(async () => ({
  tags: await listTags(true),
  serverKeywords: await serverKeywords(true),
  classification: await classificationStatus(),
  mirroring: await keywordStatus(),
}))
