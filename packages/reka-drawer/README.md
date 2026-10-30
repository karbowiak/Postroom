# Reka Drawer adapter

Nuxt UI 4.12.0 still imports `vaul-vue`. Postroom overrides that dependency with this local Vue 3 package, built entirely on Reka UI 2.11's Drawer primitives. No Vaul code, VueUse 10, or vue-demi is installed. Keep the override until a published Nuxt UI release adopts Reka Drawer itself.

The adapter maps Nuxt UI's direction, open state, snap points, completion events and nested-root names to Reka. Dismissal keeps Reka's focus management, Escape, outside-click and swipe behavior. A non-dismissible drawer still permits an explicit close button. CSS supplies enter/exit and swipe transforms because Reka is unstyled. This is a compatibility boundary for Nuxt UI, not a new application component library: use Reka directly for new drawer features. Old Vaul-only scaling, threshold, handle-only and scroll-restoration props are unsupported and typed as `never`; Postroom does not use them.

The alias retains the import name expected by Nuxt UI; `bun why vaul-vue` resolves to this local package rather than the retired npm implementation. Include `packages/` in the container build context. Tests exercise the actual Reka components through this adapter.
