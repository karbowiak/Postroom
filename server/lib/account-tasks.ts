import { currentAccount } from './accounts'
import { withAccount } from './account-context'
import { syncMail } from './mail'
import { syncDav } from './dav'
import { processEmbeddings } from './embeddings'
import { processClassifications } from './ai'
// Nitro deduplicates task names globally. User requests must instead run in the
// requesting account's context; each worker's database lease handles concurrency.
export async function runAccountTask(name: string) {
  const account = await currentAccount()
  if (!account) throw new Error('An authenticated account is required')
  return await withAccount(account.id, async () => {
    switch (name) {
      case 'sync:mail':
        return await syncMail()
      case 'sync:dav':
        return await syncDav()
      case 'embeddings:process':
        return await processEmbeddings()
      case 'ai:classify':
        return await processClassifications()
      default:
        throw new Error('Unknown account task')
    }
  })
}
