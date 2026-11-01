import { signupMode } from '../../lib/users'
export default defineEventHandler(async () => ({ signup: await signupMode() }))
