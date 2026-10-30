import { defineComponent, h, type PropType } from 'vue'
import {
  DrawerRoot as RekaRoot,
  DrawerContent as RekaContent,
  DrawerOverlay as RekaOverlay,
  DrawerHandle as RekaHandle,
  DrawerClose,
  DrawerDescription,
  DrawerPortal,
  DrawerTitle,
  DrawerTrigger,
} from 'reka-ui'
import './drawer.css'

export { DrawerClose, DrawerDescription, DrawerPortal, DrawerTitle, DrawerTrigger }
export type DrawerDirection = 'top' | 'right' | 'bottom' | 'left'
type SnapPoint = number | string | null
// Nuxt UI 4's public declarations still name these props. Only its common
// drawer surface is adapted; new application code should use Reka directly.
export interface DrawerRootProps {
  open?: boolean
  defaultOpen?: boolean
  modal?: boolean | 'trap-focus'
  dismissible?: boolean
  direction?: DrawerDirection
  activeSnapPoint?: SnapPoint
  snapPoints?: (number | string)[]
  nested?: boolean
  noBodyStyles?: boolean
  /** Vaul-only options are intentionally unsupported by this adapter. */
  closeThreshold?: never
  shouldScaleBackground?: never
  setBackgroundColorOnScale?: never
  scrollLockTimeout?: never
  fixed?: never
  handleOnly?: never
  preventScrollRestoration?: never
}
export interface DrawerRootEmits {
  (event: 'update:open' | 'animationEnd', open: boolean): void
  (event: 'update:activeSnapPoint', point: SnapPoint): void
  (event: 'close'): void
}
export const DrawerRoot = defineComponent({
  name: 'PostroomRekaDrawerRoot',
  inheritAttrs: false,
  props: {
    open: { type: Boolean, default: undefined },
    defaultOpen: { type: Boolean, default: false },
    modal: { type: [Boolean, String] as PropType<boolean | 'trap-focus'>, default: true },
    dismissible: { type: Boolean, default: true },
    direction: { type: String as PropType<DrawerDirection>, default: 'bottom' },
    activeSnapPoint: { type: [Number, String, null] as PropType<SnapPoint>, default: undefined },
    snapPoints: { type: Array as PropType<(number | string)[]>, default: undefined },
    noBodyStyles: Boolean,
  },
  emits: ['update:open', 'update:activeSnapPoint', 'animationEnd', 'close'],
  setup(props, { emit, slots }) {
    return () =>
      h(
        RekaRoot,
        {
          open: props.open,
          defaultOpen: props.defaultOpen,
          modal: props.noBodyStyles ? 'trap-focus' : props.modal,
          swipeDirection:
            props.direction === 'bottom' ? 'down' : props.direction === 'top' ? 'up' : props.direction,
          snapPoints: props.snapPoints,
          snapPoint: props.activeSnapPoint,
          'onUpdate:open': (open, details) => {
            if (!open && !props.dismissible && details.reason !== 'close-press') {
              details.cancel()
              return
            }
            emit('update:open', open)
            if (!open) emit('close')
          },
          'onUpdate:snapPoint': point => emit('update:activeSnapPoint', point),
          'onUpdate:openComplete': open => emit('animationEnd', open),
        },
        slots,
      )
  },
})
// Reka detects nested roots through context; it needs no separate primitive.
export const DrawerRootNested = DrawerRoot
export const DrawerContent = defineComponent({
  name: 'PostroomRekaDrawerContent',
  inheritAttrs: false,
  setup(_, { attrs, slots }) {
    return () => h(RekaContent, { ...attrs, class: ['postroom-drawer-content', attrs.class] }, slots)
  },
})
export const DrawerOverlay = defineComponent({
  name: 'PostroomRekaDrawerOverlay',
  inheritAttrs: false,
  setup(_, { attrs, slots }) {
    return () => h(RekaOverlay, { ...attrs, class: ['postroom-drawer-overlay', attrs.class] }, slots)
  },
})
export const DrawerHandle = defineComponent({
  name: 'PostroomRekaDrawerHandle',
  inheritAttrs: false,
  setup(_, { attrs, slots }) {
    return () => h(RekaHandle, { ...attrs, class: ['postroom-drawer-handle', attrs.class] }, slots)
  },
})
