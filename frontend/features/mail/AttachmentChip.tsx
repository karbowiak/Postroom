import { Image, nativeComponent, openUrl, platform, Scroll, signal, UrlScheme, View } from 'nsh'
import { Files } from 'postroom-native'
import { Text } from '../../ui/text'
import downloadIcon from '../../assets/icons/download.svg'
import eyeIcon from '../../assets/icons/eye.svg'
import { errorMessage } from '../../api/errors'
import { fileSize } from '../../data/format'
import type { MailAttachment } from '../../data/mail'
import { useWorkspace } from '../../state/workspace'
import { Button } from '../../ui/controls'
import { icon } from '../../ui/icons'
import { Modal } from '../../ui/Modal'
import { Icon } from '../../ui/primitives'
import { lookClass } from '../../ui/look'

/** PDFKit's view of a PDF, postroom-native's `postroom.pdf` (macOS only): `data` is the file in base64. */
const PdfDocument = nativeComponent<{ data: string }>('postroom.pdf', { props: ['data'] })

type Preview = { image: string } | { text: string } | { pdf: string }

/**
 * An attachment: icon, name and size, then Preview and Download. Pressing the file previews it when
 * it can, else downloads it. On the web they open the attachment route in the browser (Preview for
 * images). A native host previews images, text and (on macOS, with PDFKit) PDFs in the app, fetched
 * with the session (`fetchDataUrl`, `fetchBytes`), and saves to ~/Downloads, offering to open the file.
 */
export function AttachmentChip(props: { messageId: number; file: MailAttachment }) {
  const { toasts, fetchDataUrl, fetchBytes } = useWorkspace()
  const image = () => props.file.contentType.startsWith('image/')
  const text = () => props.file.contentType.startsWith('text/')
  const pdf = () => props.file.contentType === 'application/pdf' || /\.pdf$/i.test(props.file.filename ?? '')
  const viewable = () => image() || (!!fetchBytes && (text() || (pdf() && platform.os === 'macos')))
  const origin = () => UrlScheme.url()?.match(/^https?:\/\/[^/]+/)?.[0]
  /** The preview: an image's data: URL, a text file's text, or a PDF in base64. */
  const previewing = signal<Preview | null>(null)
  const failed = (title: string) => (error: unknown) => toasts.notify({ title, description: errorMessage(error), tone: 'error' })
  const route = (preview: boolean) => `/api/messages/${props.messageId}/attachments/${props.file.part}${preview ? '?preview=1' : ''}`
  /** Saves the file to ~/Downloads (a native host; nsh has no save dialog) and offers to open it. */
  async function save() {
    try {
      const file = await fetchBytes!(route(false))
      const { saveToDownloads } = await import('../../platform/downloads')
      const path = await saveToDownloads(props.file.filename || 'attachment', file.bytes)
      // openUrl refuses file: URLs; the file opens in its app (Preview for a PDF) through the native module.
      toasts.notify({
        title: 'Saved to Downloads', description: path.split('/').pop(), tone: 'success',
        action: { label: 'Open', run: () => void Files.open(path).catch(failed('Could not open the file')) },
      })
    } catch (error) {
      failed('Could not save the attachment')(error)
    }
  }
  function open(preview: boolean) {
    if (preview && fetchDataUrl && fetchBytes) {
      // The backend's preview route serves images only; a text file or a PDF comes from the attachment
      // itself (nsh grants web views no data: pages).
      const opened = failed('Could not open the attachment')
      if (image()) void fetchDataUrl(route(true)).then(url => previewing.set({ image: url }), opened)
      else if (pdf()) void fetchDataUrl(route(false)).then(url => previewing.set({ pdf: url.slice(url.indexOf(',') + 1) }), opened)
      else void fetchBytes(route(false)).then(file => previewing.set({ text: new TextDecoder().decode(file.bytes) }), opened)
      return
    }
    if (!preview && fetchBytes) { void save(); return }
    const base = origin()
    if (!base) {
      toasts.notify({ title: 'Downloads open in the browser', description: 'This app cannot save attachments yet.', tone: 'neutral' })
      return
    }
    void openUrl(`${base}${route(preview)}`)
      .catch(() => toasts.notify({ title: 'Could not open the attachment', tone: 'error' }))
  }
  const shown = () => previewing()
  return <View testID={`attachment-${props.messageId}-${props.file.part}`} class={lookClass("flex-row items-center gap-2 rounded-control border border-border bg-card pl-2.5 pr-1 py-1")}>
    <View role="button" focusable testID={`attachment-open-${props.messageId}-${props.file.part}`} onPress={() => open(viewable())}
      accessibilityLabel={`${props.file.filename || 'Attachment'}, ${fileSize(props.file.size)}`} class="flex-row items-center gap-2 shrink min-w-0">
      <Icon src={icon.clip} size={15} />
      <View class="shrink min-w-0">
        <Text class="text-small font-medium text-foreground-strong truncate max-w-[220px]">{props.file.filename || 'Attachment'}</Text>
        <Text class="text-meta text-muted-foreground tabular-nums">{fileSize(props.file.size)}</Text>
      </View>
    </View>
    {viewable() ? <Button icon={eyeIcon} variant="ghost" tone="neutral" size="sm" accessibilityLabel={`Preview ${props.file.filename}`} press={() => open(true)} /> : null}
    <Button icon={downloadIcon} variant="ghost" tone="neutral" size="sm" accessibilityLabel={`Download ${props.file.filename}`} press={() => open(false)} />
    <Modal open={shown() !== null} close={() => previewing.set(null)} title={props.file.filename || 'Attachment'} width={shown() && 'pdf' in shown()! ? 880 : 760} testID="attachment-preview">
      {(() => {
        const preview = shown()
        if (!preview) return null
        if ('image' in preview) return <Image src={preview.image} accessibilityLabel={props.file.filename} style={{ width: '100%', height: 480, objectFit: 'contain' }} />
        if ('pdf' in preview) return <PdfDocument testID="attachment-pdf" data={preview.pdf} accessibilityLabel={props.file.filename} class={lookClass("w-full h-[640px] rounded-control overflow-hidden")} />
        return <Scroll class={lookClass("h-[480px] rounded-control border border-border bg-background-muted")}>
          <Text class="p-3 font-mono text-small text-foreground">{preview.text}</Text>
        </Scroll>
      })()}
    </Modal>
  </View>
}
