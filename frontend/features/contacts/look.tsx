// The contacts view's person colors and avatar, after the reference's PersonAvatar and the
// `--avatar-h` hue that tints the contact's hero, chips and card icons.
import { colorScheme, effect, Image, signal, untracked, View } from 'nsh'
import { Text } from '../../ui/text'
import { initials, personHueDegrees } from '../../data/people'
import { useWorkspace } from '../../state/workspace'
import { oklchToRgba } from '../../ui/palette'

const dark = () => colorScheme() === 'dark'

/** sRGB `rgba()` on the person's hue; `lightness` in 0–100, `shift` turns the hue, `alpha` 0–1. */
export function hueColor(name: string, lightness: number, chroma: number, alpha = 1, shift = 0) {
  return oklchToRgba(lightness / 100, chroma, (personHueDegrees(name) + shift) % 360, alpha)
}

/** The avatar fill: two stops 35° apart, lighter in light mode, as postroom.css draws `.avatar`. */
export function avatarGradient(name: string) {
  const l = dark() ? 58 : 64
  const c = dark() ? 0.13 : 0.14
  return `linear-gradient(140deg, ${hueColor(name, l + 8, c)}, ${hueColor(name, l, c + 0.03, 1, 35)})`
}

/** The colors the detail pane derives from the person's hue. */
export const tint = {
  /** Card heading icons and row icons. */
  icon: (name: string) => dark() ? hueColor(name, 72, 0.12) : hueColor(name, 52, 0.13),
  heading: (name: string) => dark() ? hueColor(name, 70, 0.13) : hueColor(name, 55, 0.13),
  /** Row icon tiles and chips: the hue at 13–16% over the card. */
  wash: (name: string, alpha = 0.13) => hueColor(name, 70, 0.12, alpha),
  edge: (name: string) => hueColor(name, 70, 0.12, 0.28),
}

/** What a contact's photo needs: the list metadata's flag and version (the route caches by version). */
export type ContactPhoto = { id: number; hasPhoto?: boolean; photoVersion?: string | null }

/**
 * A contact's photo, the reference's contactPhotoUrl: the cached photo route on the web (the browser
 * sends the session), a `data:` URL fetched with the session on a native host; null without one.
 */
function usePhotoSource(photo: () => ContactPhoto | null | undefined) {
  const { fetchDataUrl } = useWorkspace()
  const src = signal<string | null>(null)
  effect(() => {
    const contact = photo()
    const path = contact?.hasPhoto ? `/api/contacts/${contact.id}/photo?v=${encodeURIComponent(contact.photoVersion ?? '')}` : null
    untracked(() => {
      if (!path) { src.set(null); return }
      if (!fetchDataUrl) { src.set(path); return }
      src.set(null)
      fetchDataUrl(path).then(url => { if (photo()?.id === contact!.id) src.set(url) }, () => src.set(null))
    })
  })
  return src
}

/** A round avatar with white initials, the reference's PersonAvatar, showing the contact's photo (or `src`) when it has one. */
export function ContactAvatar(props: { name: string; photo?: ContactPhoto | null; src?: string; size?: number; radius?: number; border?: number; shadow?: string; class?: string }) {
  const size = () => props.size ?? 36
  const saved = usePhotoSource(() => props.photo)
  // A picture picked in the editor shows before it is saved.
  const photo = () => props.src ?? saved()
  const failed = signal<string | null>(null)
  return <View class={'items-center justify-center shrink-0 ' + (props.class ?? '')} style={{
    width: size(), height: size(), borderRadius: props.radius ?? size() / 2,
    backgroundImage: avatarGradient(props.name),
    ...(props.border ? { borderWidth: props.border } : {}),
    boxShadow: props.shadow ?? (size() > 60
      ? `0 22px 50px -18px ${hueColor(props.name, 30, 0.1, 0.85)}`
      : `inset 0 1px 0 rgb(255 255 255 / 25%), 0 2px 6px -2px ${hueColor(props.name, 40, 0.1, 0.5)}`),
  }}>
    <Text class="font-bold text-white" style={{ fontSize: size() > 60 ? Math.round(size() / 3) : size() >= 40 ? 14 : 12, letterSpacing: 0.3,
      textShadow: '0 1px 1px rgb(0 0 0 / 18%)' }}>{initials(props.name)}</Text>
    {/* Over the initials, which stay if it fails to load. */}
    {photo() && failed() !== photo() ? <Image testID="contact-photo" src={photo()!} onError={() => failed.set(photo())} accessibilityLabel={`Photo of ${props.name}`}
      class="absolute inset-0" style={{ borderRadius: props.radius ?? size() / 2, objectFit: 'cover' }} /> : null}
  </View>
}
