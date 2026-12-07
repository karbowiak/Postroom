import { mailReporterStatus } from '../../../../../lib/mail-render/trusted-reporter'

export default defineEventHandler(event => mailReporterStatus(positiveIntegerParam(event)))
