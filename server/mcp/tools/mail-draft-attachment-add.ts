import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { attachBase64 } from '../../lib/mcp-mail'
export default defineMcpTool({
  name: 'mail_draft_attachment_add',
  title: 'Attach bytes to a draft',
  description:
    'Upload base64 attachment content to an editable draft. No URL/filesystem fetching. Limits: 10 MB each, 20 MB total, 30 attachments. Then save the returned attachment ID in the draft attachmentIds. This never sends mail.',
  ...toolHints('mail.write', false, false, false),
  inputSchema: {
    draftId: z.string().uuid(),
    filename: z.string().max(200),
    contentType: z.string().max(200),
    data: z.string().min(1).max(13981016),
  },
  handler: async p =>
    await scopedResult(
      'mail.write',
      async () => await attachBase64(p.draftId, p.filename, p.contentType, p.data),
    ),
})
