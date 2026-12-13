// Shared attachment/document file kind icons, labels, and tones for FilesView and CardHighlights.
import type { ImageAsset } from 'nsh/types'
import type { FileKind } from '../../data/mailHighlight'
import { icon } from '../../ui/icons'

export const fileKinds: Record<FileKind, { label: string; icon: ImageAsset; tone: string }> = {
  pdf: { label: 'PDFs', icon: icon.fileText, tone: 'c-red' },
  image: { label: 'Images', icon: icon.image, tone: 'c-purple' },
  document: { label: 'Documents', icon: icon.fileText, tone: 'c-blue' },
  spreadsheet: { label: 'Spreadsheets', icon: icon.fileSpreadsheet, tone: 'c-green' },
  archive: { label: 'Archives', icon: icon.fileArchive, tone: 'c-yellow' },
  calendar: { label: 'Calendar', icon: icon.calendar, tone: 'c-pink' },
  other: { label: 'Other', icon: icon.file, tone: 'muted-foreground' },
}
