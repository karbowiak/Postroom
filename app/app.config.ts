export default defineAppConfig({
  ui: {
    colors: { primary: 'emerald', neutral: 'zinc' },
    // Notices sit inside panes and forms; a solid banner outshouts the content around it.
    alert: { defaultVariants: { variant: 'soft' } },
    // Toasts take the dark toast surface from postroom.css, so they never blend into the page.
    toast: {
      slots: {
        root: 'bg-(--toast-bg) ring-(--toast-edge) rounded-(--radius-card) shadow-xl',
        title: 'text-(--toast-ink)',
        description: 'text-(--toast-muted)',
      },
    },
  },
})
