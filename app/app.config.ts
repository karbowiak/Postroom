export default defineAppConfig({
  ui: {
    colors: { primary: 'emerald', neutral: 'zinc' },
    // Notices sit inside panes and forms; a solid banner outshouts the content around it.
    alert: { defaultVariants: { variant: 'soft' } },
  },
})
