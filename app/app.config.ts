export default defineAppConfig({
  ui: {
    colors: { primary: 'emerald', neutral: 'zinc' },
    // Notices sit inside panes and forms; a solid banner outshouts the content around it.
    alert: { defaultVariants: { variant: 'soft' } },
    // Toasts take the dark toast surface from postroom.css, so they never blend into the page.
    // On a phone (below 700px) a toast is a thin bar along the bottom edge: its title and action.
    toast: {
      slots: {
        root: 'bg-(--toast-bg) ring-(--toast-edge) rounded-(--radius-card) shadow-xl max-[699px]:items-center max-[699px]:rounded-none max-[699px]:px-4 max-[699px]:py-2 max-[699px]:ring-0',
        title: 'text-(--toast-ink)',
        description: 'text-(--toast-muted) max-[699px]:hidden',
        close: 'max-[699px]:hidden',
      },
    },
  },
})
