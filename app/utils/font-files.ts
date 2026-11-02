import type { interfaceFonts } from '#shared/appearance'
import publicSans400 from '@fontsource/public-sans/files/public-sans-latin-400-normal.woff2?url'
import publicSans500 from '@fontsource/public-sans/files/public-sans-latin-500-normal.woff2?url'
import publicSans600 from '@fontsource/public-sans/files/public-sans-latin-600-normal.woff2?url'
import publicSans700 from '@fontsource/public-sans/files/public-sans-latin-700-normal.woff2?url'
import inter from '@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url'
import geist from '@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?url'
import atkinson from '@fontsource-variable/atkinson-hyperlegible-next/files/atkinson-hyperlegible-next-latin-wght-normal.woff2?url'
import ibmPlex from '@fontsource-variable/ibm-plex-sans/files/ibm-plex-sans-latin-wght-normal.woff2?url'
import manrope from '@fontsource-variable/manrope/files/manrope-latin-wght-normal.woff2?url'
import nunito from '@fontsource-variable/nunito/files/nunito-latin-wght-normal.woff2?url'

/**
 * The Latin files of each interface font, preloaded so the first paint already uses the chosen
 * font instead of swapping it in (and shifting text) once the stylesheet discovers it.
 */
export const interfaceFontFiles: Record<keyof typeof interfaceFonts, string[]> = {
  'public-sans': [publicSans400, publicSans500, publicSans600, publicSans700],
  inter: [inter],
  geist: [geist],
  atkinson: [atkinson],
  'ibm-plex': [ibmPlex],
  manrope: [manrope],
  nunito: [nunito],
  system: [],
}
