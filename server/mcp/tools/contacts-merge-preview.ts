import { defineMcpTool } from '@nuxtjs/mcp-toolkit/server'
import { toolHints, scopedResult } from '../../lib/mcp-tools'
import { mergeSchema, previewContactMerge } from '../../lib/contact-merge'
export default defineMcpTool({
  name: 'contacts_merge_preview',
  title: 'Preview a contact merge',
  description:
    'Preview a merge without writing anything. Keeps the primary identity, combines fields/groups and remaps grouped custom labels. Lists scalar conflicts and returns a planHash bound to every source version. Review this before contacts_merge.',
  ...toolHints('contacts.read', false, true, false),
  inputSchema: mergeSchema.shape,
  handler: async p => await scopedResult('contacts.read', async () => await previewContactMerge(p)),
})
