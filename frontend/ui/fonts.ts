// The interface and reading fonts the Appearance settings offer (assets/fonts, each with its
// LICENSE-* file; all SIL Open Font License). Importing a font registers it before the first frame
// and gives its family name. The `font-sans` theme token names the interface font (state/appearance.ts
// sets it); reading text names its family itself (readingStyle).
import type { Schemas } from '../api/client'
import { look } from './look'
import publicSans from '../assets/fonts/public-sans-latin-400-normal.woff2'
import '../assets/fonts/public-sans-latin-500-normal.woff2'
import '../assets/fonts/public-sans-latin-600-normal.woff2'
import '../assets/fonts/public-sans-latin-700-normal.woff2'
import inter from '../assets/fonts/inter-latin-400-normal.woff2'
import '../assets/fonts/inter-latin-500-normal.woff2'
import '../assets/fonts/inter-latin-600-normal.woff2'
import '../assets/fonts/inter-latin-700-normal.woff2'
import geist from '../assets/fonts/geist-sans-latin-400-normal.woff2'
import '../assets/fonts/geist-sans-latin-500-normal.woff2'
import '../assets/fonts/geist-sans-latin-600-normal.woff2'
import '../assets/fonts/geist-sans-latin-700-normal.woff2'
import atkinson from '../assets/fonts/atkinson-hyperlegible-next-latin-400-normal.woff2'
import '../assets/fonts/atkinson-hyperlegible-next-latin-500-normal.woff2'
import '../assets/fonts/atkinson-hyperlegible-next-latin-600-normal.woff2'
import '../assets/fonts/atkinson-hyperlegible-next-latin-700-normal.woff2'
import ibmPlex from '../assets/fonts/ibm-plex-sans-latin-400-normal.woff2'
import '../assets/fonts/ibm-plex-sans-latin-500-normal.woff2'
import '../assets/fonts/ibm-plex-sans-latin-600-normal.woff2'
import '../assets/fonts/ibm-plex-sans-latin-700-normal.woff2'
import manrope from '../assets/fonts/manrope-latin-400-normal.woff2'
import '../assets/fonts/manrope-latin-500-normal.woff2'
import '../assets/fonts/manrope-latin-600-normal.woff2'
import '../assets/fonts/manrope-latin-700-normal.woff2'
import nunito from '../assets/fonts/nunito-latin-400-normal.woff2'
import '../assets/fonts/nunito-latin-500-normal.woff2'
import '../assets/fonts/nunito-latin-600-normal.woff2'
import '../assets/fonts/nunito-latin-700-normal.woff2'
import literata from '../assets/fonts/literata-latin-400-normal.woff2'
import '../assets/fonts/literata-latin-700-normal.woff2'
import sourceSerif from '../assets/fonts/source-serif-4-latin-400-normal.woff2'
import '../assets/fonts/source-serif-4-latin-700-normal.woff2'
import newsreader from '../assets/fonts/newsreader-latin-400-normal.woff2'
import '../assets/fonts/newsreader-latin-700-normal.woff2'
import jetbrainsMono from '../assets/fonts/jetbrains-mono-latin-400-normal.woff2'
import '../assets/fonts/jetbrains-mono-latin-700-normal.woff2'

/** The system's own interface font, for the System typeface. */
export const systemFamily = 'system-ui'

/** Each interface font's family; System has none, so the platform's own font shows. */
export const interfaceFamilies: Record<Schemas['InterfaceFont'], string | null> = {
  'public-sans': publicSans, inter, geist, atkinson, 'ibm-plex': ibmPlex, manrope, nunito, system: null,
}

/** Each reading font's family; Interface reads in the interface font. */
export const readingFamilies: Record<Schemas['ReadingFont'], string | null> = {
  interface: null, literata, 'source-serif': sourceSerif, newsreader, atkinson, mono: jetbrainsMono,
}

/** Plain-text messages, notes and event descriptions: the reading font at the reading size. */
export const readingStyle = () => {
  const { readingFont, readingSize } = look()
  return { fontFamily: readingFamilies[readingFont] ?? undefined, fontSize: readingSize, lineHeight: Math.round(readingSize * 1.55) }
}
