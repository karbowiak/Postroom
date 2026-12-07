export default defineNuxtRouteMiddleware(async to => {
  const { data } = await useFetch('/api/auth/session', { key: 'auth-session' })
  if (!data.value?.user && to.path !== '/login') {
    return navigateTo({ path: '/login', query: { next: to.fullPath } })
  }
  if (data.value?.user && to.path === '/login') return navigateTo('/mail/inbox')
  // Files moved into Mail; old links keep their filters.
  if (to.path === '/files') {
    return navigateTo({ path: mailFilesPath, query: to.query }, { replace: true, redirectCode: 301 })
  }
  if (!['/login', '/oauth/consent'].includes(to.path) && !parseWorkspacePath(to.path)) {
    throw createError({ statusCode: 404, message: 'Page not found' })
  }
  // Settings pages have their own address; older ?section= links and aliases land on the current one.
  // A bare /settings stays: a phone shows the settings menu there, a wide screen shows Profile.
  if (to.path.startsWith('/settings') && typeof to.query.section === 'string') {
    const target = settingsPath(to.query.section)
    return navigateTo(target, { replace: true, redirectCode: 302 })
  }
  const named = to.path.match(/^\/settings\/([a-z-]+)$/)?.[1]
  if (named && settingsPath(named) !== to.path) return navigateTo(settingsPath(named), { replace: true })
  if (to.path === '/' || to.path === '/mail') {
    return navigateTo(
      workspacePath(
        typeof to.query.view === 'string' &&
          ['mail', 'calendar', 'contacts', 'files', 'mcp', 'activity', 'settings'].includes(to.query.view)
          ? to.query.view
          : 'mail',
      ),
      { replace: true, redirectCode: 302 },
    )
  }
})
