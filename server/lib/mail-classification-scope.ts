import { db } from './db'
import { rolePaths } from './mail-collections'
// A clean copy of a message can be classified; a copy marked as junk cannot.
// Keep this shared by enqueue, worker claims, final writes and Needs Review.
export async function classificationEligibility(alias = 'm') {
  const params: string[] = []
  const roots = await rolePaths('junk')
  const clauses = [
    `NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(${alias}.flags) junk_flag WHERE lower(junk_flag.value) IN ('$junk','junk',chr(92)||'junk'))`,
  ]
  if (roots.length) {
    const boxes = (await db().prepare('SELECT path,delimiter FROM mailboxes').all()) as {
      path: string
      delimiter: string | null
    }[]
    const folders = roots.map(path => {
      const prefix = path + (boxes.find(box => box.path === path)?.delimiter || '/')
      params.push(path, prefix, prefix)
      return '(junk_box.path=? OR substr(junk_box.path,1,length(?))=?)'
    })
    clauses.push(
      `NOT EXISTS(SELECT 1 FROM mailboxes junk_box WHERE junk_box.id=${alias}.mailbox_id AND (${folders.join(' OR ')}))`,
    )
  }
  return { sql: clauses.join(' AND '), params }
}
