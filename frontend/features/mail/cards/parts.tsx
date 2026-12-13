// Small pieces of the cards inbox: tag icons, the hidden-tag count and the unread dot.
import { View } from 'nsh'
import { Text } from '../../../ui/text'
import type { ImageAsset } from 'nsh/types'
import { tagIconName } from '../../../data/mailCards'
import tag from '../../../assets/icons/tag.svg'
import userRound from '../../../assets/icons/user-round.svg'
import briefcase from '../../../assets/icons/briefcase.svg'
import plane from '../../../assets/icons/plane.svg'
import shoppingBag from '../../../assets/icons/shopping-bag.svg'
import landmark from '../../../assets/icons/landmark.svg'
import newspaper from '../../../assets/icons/newspaper.svg'
import circleAlert from '../../../assets/icons/circle-alert.svg'
import receiptText from '../../../assets/icons/receipt-text.svg'
import packageIcon from '../../../assets/icons/package.svg'
import shieldAlert from '../../../assets/icons/shield-alert.svg'
import house from '../../../assets/icons/house.svg'
import heartPulse from '../../../assets/icons/heart-pulse.svg'
import ticket from '../../../assets/icons/ticket.svg'
import users from '../../../assets/icons/users.svg'
import bell from '../../../assets/icons/bell.svg'
import repeat from '../../../assets/icons/repeat.svg'
import code from '../../../assets/icons/code.svg'
import graduationCap from '../../../assets/icons/graduation-cap.svg'
import fileSignature from '../../../assets/icons/file-signature.svg'

const tagIcons: Record<string, ImageAsset> = {
  tag, 'user-round': userRound, briefcase, plane, 'shopping-bag': shoppingBag, landmark, newspaper, 'circle-alert': circleAlert,
  'receipt-text': receiptText, package: packageIcon, 'shield-alert': shieldAlert, house, 'heart-pulse': heartPulse, ticket, users,
  bell, repeat, code, 'graduation-cap': graduationCap, 'file-signature': fileSignature,
}

/** A preset tag's icon; a custom tag uses the generic one. */
export const tagIcon = (name: string) => tagIcons[tagIconName(name)] ?? tag

/** "+2" for tags the card does not list. */
export function MoreTags(props: { count: number }) {
  return <View accessibilityLabel={props.count === 1 ? '1 more tag' : `${props.count} more tags`} class="shrink-0 min-h-5 px-1.5 rounded-[6px] bg-muted justify-center">
    <Text class="text-meta font-medium text-muted-foreground tabular-nums">{'+' + props.count}</Text>
  </View>
}

/** The unread mark: an accent dot with a soft halo, edged in the card color where it sits on an avatar. */
export function UnreadDot(props: { onAvatar?: boolean }) {
  return <View accessibilityLabel="Unread" class={'w-[9px] h-[9px] rounded-full bg-primary ' + (props.onAvatar ? 'border-2 border-card w-[11px] h-[11px]' : '')} />
}
