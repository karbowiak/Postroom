import { getGroupwareAccount, requestGroupwareSync } from '../../../../../lib/groupware-accounts'
import { queueAccountJob } from '../../../../../lib/background-jobs'
export default defineEventHandler(async event => {
  const account = await getGroupwareAccount(Number(getRouterParam(event, 'id')))
  await requestGroupwareSync(account.id)
  await queueAccountJob('dav:sync')
  setResponseStatus(event, 202)
  return { accepted: true }
})
