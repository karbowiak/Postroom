import { hash } from './db'
import { currentMailAccount } from './mail-accounts'

/** One lease per folder of one mail account: two accounts' INBOX folders never wait on each other. */
export async function folderLeaseName(path: string) {
  return `sync:folder:${(await currentMailAccount())?.id ?? 0}:${hash(path)}`
}
