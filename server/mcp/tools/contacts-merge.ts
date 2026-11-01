import { z } from 'zod'
import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { mergeSchema, mergeContacts } from '../../lib/contact-merge'
export default defineMcpTool({
  name: 'contacts_merge',
  title: 'Apply a reviewed contact merge',
  description:
    'Apply exactly a contacts_merge_preview planHash. Source contacts remain by default. deleteSources=true conditionally deletes sources only after saving the primary; conflicting scalar fields block source deletion. Multi-contact DAV operations are not atomic: partial completion is reported; inspect state before retrying.',
  ...toolHints('contacts.write', true, false, false),
  inputSchema: {
    ...mergeSchema.shape,
    planHash: z.string().regex(/^[a-f0-9]{64}$/),
    deleteSources: z.boolean().default(false),
  },
  handler: async p => await scopedResult('contacts.write', async () => await mergeContacts(p)),
})
