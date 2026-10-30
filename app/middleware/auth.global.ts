export default defineNuxtRouteMiddleware(async to => {
  const { data } = await useFetch('/api/auth/session', { key: 'auth-session' })
  if (!data.value?.user && to.path !== '/login') {
    return navigateTo({ path: '/login', query: { next: to.fullPath } })
  }
  if (data.value?.user && to.path === '/login') return navigateTo('/mail/inbox')
  if (!['/login', '/oauth/consent'].includes(to.path) && !parseWorkspacePath(to.path)) {
    throw createError({ statusCode: 404, message: 'Page not found' })
  }
  if (to.path === '/' || to.path === '/mail') {
    return navigateTo(
      workspacePath(
        typeof to.query.view === 'string' &&
          ['mail', 'calendar', 'contacts', 'mcp', 'activity', 'settings'].includes(to.query.view)
          ? to.query.view
          : 'mail',
      ),
      { replace: true, redirectCode: 302 },
    )
  }
})
