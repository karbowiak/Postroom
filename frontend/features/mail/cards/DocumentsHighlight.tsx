import { cleanup, Image, Scroll, signal, View } from 'nsh'
import { Text } from '../../../ui/text'
import type { ImageAsset } from 'nsh/types'
import { fileSize } from '../../../data/format'
import type { DocumentFile, DocumentsHighlight } from '../../../data/mailHighlight'
import { cardImagePath, cardImageSrc, fileKind, fileTypeLabel, isCardPhoto } from '../../../data/mailHighlight'
import { useWorkspace } from '../../../state/workspace'
import { icon } from '../../../ui/icons'
import { Icon } from '../../../ui/primitives'
import { focusRing, isPhone, tokenColor } from '../../../ui/theme'
import { fileKinds } from '../fileKinds'
import { lookClass } from '../../../ui/look'
import { tip } from '../../../ui/tooltip'

const panel = 'rounded-row bg-muted/70 border border-border'

/**
 * Attachments: thumbnails of the pictures the card image routes serve, then a row of file tiles. The
 * thumbnails load only for a card whose files include a JPEG, PNG or WebP.
 */
export function DocumentsTile(props: { id: () => number; index: number; open: () => void; documents: () => DocumentsHighlight }) {
  const { api, queries } = useWorkspace()
  const documents = () => props.documents()
  const photoFiles = () => documents().files.filter(isCardPhoto)
  const photos = queries.query(() => photoFiles().length ? ['card-images', props.id()] : false,
    ([, id]) => api.get('/api/messages/{id}/card-images', { params: { id: id as number } }), { staleTime: 10 * 60_000 })
  const shown = () => photos.data()?.items ?? []
  // Pictures the routes could not thumbnail stay in the file row.
  const tiles = () => documents().files.filter(file => !isCardPhoto(file) || ((photos.data() !== undefined || photos.error() !== undefined) && !shown().some(p => p.part === file.partIndex)))
  const morePhotos = () => photos.data()?.more ?? 0
  const moreFiles = () => Math.max(0, documents().count - documents().files.length - morePhotos())
  return <View testID={`highlight-${props.id()}-${props.index}`} accessibilityLabel={`${documents().count} ${documents().count === 1 ? 'attachment' : 'attachments'}`} class="gap-1.5 min-w-0">
    {photoFiles().length && !photos.error() ? <View testID={'highlight-photos-' + props.id()} class="flex-row items-center gap-1.5">
      {photos.data() === undefined
        ? photoFiles().map(() => <View class={lookClass("w-16 h-16 rounded-row bg-muted border border-border animate-pulse motion-reduce:animate-none")} />)
        : shown().map(photo => <Thumbnail id={props.id} photo={photo} open={props.open} />)}
      {morePhotos() > 0 ? <View accessibilityLabel={morePhotos() === 1 ? '1 more picture' : `${morePhotos()} more pictures`} class={lookClass("h-16 px-2.5 rounded-row bg-muted border border-border items-center justify-center")}>
        <Text class="text-small font-semibold text-muted-foreground tabular-nums">{'+' + morePhotos()}</Text>
      </View> : null}
    </View> : null}
    {tiles().length ? isPhone()
      // A phone's left swipe belongs to the card (SwipeRow), so the row does not scroll there: the first
      // file keeps a readable width and the rest are counted.
      ? <View class="flex-row gap-1.5 min-w-0"><FileTile id={props.id} file={tiles()[0]!} open={props.open} shrink /><MoreFiles count={tiles().length - 1 + moreFiles()} /></View>
      // Listening keeps a sideways scroll here from reaching the shell's swipe Back and Forward.
      : <Scroll horizontal scrollbar={false} onWheel={() => {}} testID={'highlight-files-' + props.id()} class="min-w-0" contentClass="flex-row gap-1.5">
        {tiles().map(file => <FileTile id={props.id} file={file} open={props.open} />)}<MoreFiles count={moreFiles()} />
      </Scroll> : null}
  </View>
}

function MoreFiles(props: { count: number }) {
  return <>{props.count > 0 ? <View accessibilityLabel={`${props.count} more ${props.count === 1 ? 'file' : 'files'}`}
    class={lookClass(panel + ' h-11 px-2.5 items-center justify-center')}>
    <Text class="text-meta font-semibold text-muted-foreground tabular-nums">{'+' + props.count}</Text>
  </View> : null}</>
}

/** One picture: a rounded square thumbnail; one that fails shows the image icon. */
function Thumbnail(props: { id: () => number; photo: { id: string; filename: string }; open: () => void }) {
  const { fetchDataUrl, mode } = useWorkspace()
  const failed = signal(false)
  const loaded = signal(false)
  let disposed = false
  cleanup(() => { disposed = true })
  // A native host's source is a promise of a data: URL (fetched with the session cookie).
  const source = mode === 'api' && fetchDataUrl
    ? fetchDataUrl(cardImagePath(props.id(), props.photo.id))
    : cardImageSrc(props.id(), props.photo.id)
  const src = signal<string | ImageAsset | null>(source instanceof Promise ? null : source)
  if (source instanceof Promise) source.then(url => { if (!disposed) src.set(url) }, () => { if (!disposed) failed.set(true) })
  return <View role="button" focusable testID={`highlight-photo-${props.id()}-${props.photo.id}`} accessibilityLabel={`Picture ${props.photo.filename}`}
    tooltip={tip(props.photo.filename)} onPress={props.open}
    class={lookClass(focusRing + ' w-16 h-16 rounded-row overflow-hidden bg-muted border border-border items-center justify-center hover:border-primary ')}>
    {failed() ? <View testID="photo-failed"><Icon src={icon.image} size={18} /></View>
      : src() ? <Image testID="photo-image" src={src()!} onLoad={() => loaded.set(true)} onError={() => failed.set(true)}
        accessibilityState={{ busy: !loaded() }} style={{ width: 64, height: 64, objectFit: 'cover' }} /> : null}
  </View>
}

/** One file: its family's icon on the left, the name and "PDF · 58 KB" on the right. */
function FileTile(props: { id: () => number; file: DocumentFile; open: () => void; shrink?: boolean }) {
  const kind = () => fileKinds[fileKind(props.file.type, props.file.filename)]
  return <View role="button" focusable testID={`highlight-file-${props.id()}-${props.file.partIndex}`}
    accessibilityLabel={`${props.file.filename}, ${fileTypeLabel(props.file)}, ${fileSize(props.file.size)}`} tooltip={tip(props.file.filename)} onPress={props.open}
    class={lookClass(focusRing + ' ' + (panel + ' h-11 flex-row items-center gap-2 pl-1.5 pr-2.5 hover:bg-hover '
      + (props.shrink ? 'flex-1 min-w-0 max-w-[220px]' : 'w-[196px]')))}>
    <View class={`w-8 h-8 shrink-0 rounded-[7px] items-center justify-center bg-${kind().tone}/12`}>
      <Icon src={kind().icon} size={16} color={tokenColor(kind().tone)} />
    </View>
    <View class="flex-1 min-w-0">
      <Text class="truncate text-meta font-medium text-foreground-strong">{props.file.filename}</Text>
      <Text class="truncate text-tiny text-muted-foreground tabular-nums">{`${fileTypeLabel(props.file)} · ${fileSize(props.file.size)}`}</Text>
    </View>
  </View>
}
