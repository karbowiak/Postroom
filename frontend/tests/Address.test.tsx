import { expect, open, test } from 'nsh/test'

const address = async (app: Awaited<ReturnType<typeof open>>) => {
  await app.press('label:Read address')
  return app.texts().find(t => t.startsWith('address: '))?.slice(9) ?? ''
}

test('keeps the web address in step with the workspace', async () => {
  const app = await open('./Address.tsx', { width: 1180, height: 760, platform: 'web' }).catch(error => {
    if (error?.code === 'ERR_NSH_TEST_UNSUPPORTED') return null
    throw error
  })
  // A desktop --target run accepts the option but runs as its own OS, which has no address bar.
  if (!app || !(await address(app)).startsWith('web ')) return
  await app.waitFor('id:message-2')
  await app.press('id:message-2')
  expect(await address(app)).toContain('/mail/2')
  await app.press('id:mailbox-archive')
  expect(await address(app)).toContain('/mail/archive')
  await app.press('label:Calendar')
  expect(await address(app)).toContain('/calendar')
})
