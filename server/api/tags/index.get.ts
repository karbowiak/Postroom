import { listTags, serverKeywords } from '../../lib/tags'
import { classificationStatus } from '../../lib/ai'
import { keywordStatus } from '../../lib/mail-keywords'
export default defineEventHandler(() => ({
  tags: listTags(),
  serverKeywords: serverKeywords(),
  classification: classificationStatus(),
  mirroring: keywordStatus(),
}))
