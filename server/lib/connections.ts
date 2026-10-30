import { z } from 'zod'
import { createError } from 'h3'
import { credentials, currentAccount, instanceConnections, saveCredentials } from './accounts'
import { davClient } from './dav'
import { publishEvent } from './events'
export const nextcloudSettingsSchema = z.object({
  url: z.string().url(),
  user: z.string().trim().min(1).max(254),
  password: z.string().max(1024).optional(),
})
export function connectionSettings() {
  const saved = credentials()
  const account = currentAccount()!
  const instance = instanceConnections()
  return {
    mail: {
      host: saved.mail.host,
      port: saved.mail.port,
      user: saved.mail.user,
      hasPassword: !!saved.mail.password,
    },
    nextcloud: {
      url: saved.nextcloud?.url || instance.nextcloudUrl,
      user: saved.nextcloud?.user || account.email,
      configured: !!saved.nextcloud,
      hasPassword: !!saved.nextcloud?.password,
    },
  }
}
export function nextcloudCredentials(input: z.infer<typeof nextcloudSettingsSchema>) {
  const instance = instanceConnections()
  const url = new URL(input.url)
  const approved = instance.nextcloudUrl
  if (
    !approved ||
    url.href.replace(/\/$/, '') !== new URL(approved).href.replace(/\/$/, '') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw createError({
      statusCode: 400,
      message: 'Use the Nextcloud address configured for this Postroom instance.',
    })
  }
  const prior = credentials().nextcloud
  const password = input.password || (prior?.user === input.user ? prior.password : '')
  if (!password) throw createError({ statusCode: 400, message: 'Enter a Nextcloud app password.' })
  return { url: url.href.replace(/\/$/, ''), user: input.user, password }
}
export async function testNextcloud(input: z.infer<typeof nextcloudSettingsSchema>) {
  const cloud = nextcloudCredentials(input)
  const [caldav, carddav] = await Promise.all([davClient('caldav', cloud), davClient('carddav', cloud)])
  const [calendars, books] = await Promise.all([caldav.fetchCalendars(), carddav.fetchAddressBooks()])
  return { calendars: calendars.length, addressBooks: books.length }
}
export function saveNextcloud(input: z.infer<typeof nextcloudSettingsSchema>) {
  const account = currentAccount()!
  const saved = credentials()
  saveCredentials(account.id, { ...saved, nextcloud: nextcloudCredentials(input) })
  publishEvent('settings', { section: 'connections' })
  return connectionSettings()
}
