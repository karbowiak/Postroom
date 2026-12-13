import { effect, signal, untracked } from 'nsh'
import { Text } from '../../ui/text'
import { requestId } from '../../state/core'
import type { FolderMutation } from '../../state/mail'
import { useWorkspace } from '../../state/workspace'
import { Button, Field, TextField } from '../../ui/controls'
import { Modal } from '../../ui/Modal'
import { errorMessage } from '../../api/errors'

export type FolderEdit = { mode: 'create' | 'rename' | 'delete'; mailAccountId: number; folderId?: number; path?: string } | null

/** Create, rename or delete a mail folder, the reference's FolderDialog. */
export function FolderDialog(props: { edit: FolderEdit; close: () => void }) {
  const { queries, toasts, mail } = useWorkspace()
  const name = signal('')
  const error = signal('')
  effect(() => { const edit = props.edit; untracked(() => { name.set(edit?.mode === 'rename' ? edit.path ?? '' : ''); error.set('') }) })
  // state/mail.ts follows a change the backend still runs, and throws for one that did not apply.
  const change = queries.mutation((op: FolderMutation) => mail.changeFolder(op),
    { invalidates: () => [['mail'], ['status']] })
  async function submit() {
    const edit = props.edit
    if (!edit) return
    if (edit.mode !== 'delete' && !name().trim()) return error.set('Enter a folder name.')
    const folderId = edit.folderId ?? mail.folders.data()?.find(f => f.accountId === edit.mailAccountId && f.path === edit.path)?.id
    if (edit.mode !== 'create' && folderId === undefined) return error.set('Folder not found.')
    try {
      const result = await change.run(edit.mode === 'create'
        ? { mode: 'create', path: name().trim(), mailAccountId: edit.mailAccountId, requestId: requestId() }
        : edit.mode === 'rename'
          ? { mode: 'rename', folderId: folderId!, destination: name().trim(), requestId: requestId() }
          : { mode: 'delete', folderId: folderId!, requestId: requestId() })
      if (edit.mode !== 'create' && mail.mailbox().folder === edit.path && (!mail.mailbox().mailAccountId || mail.mailbox().mailAccountId === edit.mailAccountId)) {
        mail.chooseMailbox({ kind: 'folder', folder: 'INBOX' })
      }
      toasts.notify({ title: edit.mode === 'create' ? `Created ${name().trim()}` : edit.mode === 'rename' ? `Renamed to ${name().trim()}` : `Deleted ${edit.path}`,
        description: result.movedMessages ? `${result.movedMessages} messages moved` : undefined })
      props.close()
    } catch (failure) {
      error.set(errorMessage(failure))
    }
  }
  const title = () => props.edit?.mode === 'create' ? 'New folder' : props.edit?.mode === 'rename' ? 'Rename folder' : 'Delete folder'
  return <Modal open={props.edit !== null} close={props.close} title={title()} width={460} testID="folder-dialog"
    footer={<>
      <Button label="Cancel" variant="outline" tone="neutral" press={props.close} />
      <Button label={props.edit?.mode === 'delete' ? 'Delete folder' : props.edit?.mode === 'rename' ? 'Rename' : 'Create folder'}
        tone={props.edit?.mode === 'delete' ? 'error' : 'primary'} loading={change.pending()} press={() => void submit()} testID="folder-submit" />
    </>}>
    {props.edit?.mode === 'delete'
      ? <Text class="text-body text-foreground">{`Delete “${props.edit.path}”? Its messages move to Deleted.`}</Text>
      : <Field label="Folder name" error={error() || undefined}>
        <TextField value={name()} change={name.set} placeholder="Projects" testID="folder-name" submit={() => void submit()} />
      </Field>}
    {props.edit?.mode === 'delete' && error() ? <Text class="text-small text-c-red">{error()}</Text> : null}
  </Modal>
}
