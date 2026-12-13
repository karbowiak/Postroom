// Text drawn at the interface size: its classes go through lookClass (ui/look.ts). Import Text from
// here rather than from nsh, so every text follows the Appearance settings.
import { split, Text as HostText } from 'nsh'
import type { TextProps } from 'nsh/types'
import { lookClass } from './look'

export function Text(props: TextProps) {
  const [own, rest] = split(props, ['class', 'children'])
  return <HostText {...rest} class={lookClass(own.class)}>{own.children}</HostText>
}
