import { connectedAccountViews } from '../../../lib/connected-accounts'
/** Connected accounts with their mail and their calendars and contacts; passwords never leave the server. */
export default defineEventHandler(async () => ({ accounts: await connectedAccountViews() }))
