import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { objectId } from '../../lib/mcp-schemas'
import { readAttachment } from '../../lib/mcp-mail'
export default defineMcpTool({
  name: 'mail_attachment_get',
  title: 'Read an email attachment',
  description:
    'Read bounded attachment bytes as base64 plus decoded text for text/* MIME types. index is zero-based. Follow nextOffset for large files; no external URL is fetched and this never marks mail read.',
  ...toolHints('mail.read', false, true, false),
  inputSchema: {
    id: objectId,
    index: z.number().int().min(0),
    offset: z.number().int().min(0).default(0),
    length: z.number().int().min(1).max(196608).default(49152),
  },
  handler: async p =>
    await scopedResult('mail.read', async () => await readAttachment(p.id, p.index, p.offset, p.length)),
})
