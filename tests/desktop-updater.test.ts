// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

it('uses the fixed app manifest and requires signed version metadata', () => {
  const config = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'))
  expect(config.plugins.updater).toMatchObject({
    endpoints: ['https://github.com/karbowiak/Postroom/releases/download/app-latest/latest.json'],
    requireSignedVersion: true,
  })
})

it('shows changelog text and starts installation only after confirmation', async () => {
  const page = readFileSync('src-tauri/setup/update.html', 'utf8')
  document.body.innerHTML = page.match(/<body>([\s\S]*)<\/body>/)?.[1] || ''
  const invoke = vi.fn().mockResolvedValueOnce({ version: '1.2.3', notes: '### Fixed\n- <img src=x> text' })
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke })
  const script = readFileSync('src-tauri/setup/update.js', 'utf8')
  window.eval(`(() => { ${script} })()`)
  await vi.waitFor(() =>
    expect(document.querySelector('h1')?.textContent).toBe('Postroom 1.2.3 is available'),
  )
  expect(document.querySelector('#notes')?.textContent).toBe('Fixed\n- <img src=x> text')
  expect(document.querySelector('#notes img')).toBeNull()
  expect(document.querySelector('section[aria-label="Release notes"] a')?.getAttribute('href')).toBe(
    'https://github.com/karbowiak/Postroom/releases',
  )
  expect(invoke).toHaveBeenCalledExactlyOnceWith('pending_update', undefined)
  document.querySelector<HTMLButtonElement>('#install')!.click()
  await vi.waitFor(() => expect(invoke).toHaveBeenLastCalledWith('install_update', { version: '1.2.3' }))
})
