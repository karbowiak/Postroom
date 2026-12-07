// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { computed, createSSRApp, defineComponent, onMounted, ref } from 'vue'
import { renderToString } from '@vue/server-renderer'
import Login from '../app/pages/login.vue'

afterEach(() => vi.unstubAllGlobals())

it('renders a sign-in form whose native submit cannot navigate before hydration', async () => {
  for (const [name, value] of Object.entries({
    ref,
    computed,
    onMounted,
    useRoute: () => ({ query: {} }),
    useFetch: async () => ({ data: ref({}) }),
  })) {
    vi.stubGlobal(name, value)
  }
  const app = createSSRApp(Login)
  const stub = defineComponent({ template: '<span><slot /></span>' })
  for (const name of [
    'UColorModeButton',
    'UFormField',
    'UInput',
    'UCheckbox',
    'UButton',
    'UIcon',
    'UAlert',
  ]) {
    app.component(name, stub)
  }
  document.body.innerHTML = await renderToString(app)
  expect(document.querySelector('form')?.getAttribute('method')).toBe('dialog')
  expect(document.querySelector('form [label^="Remember this browser"]')).toBeNull()
})
