import { z } from 'zod'
export const objectId = z.number().int().positive()
/** Mail tools that name folders by path: paths repeat across mail accounts (each has an INBOX). */
export const mailAccountId = objectId
  .optional()
  .describe('Mail account from mail_folders; folder paths are then that account’s. Omit for all accounts.')
export const etag = z
  .string()
  .min(1)
  .max(512)
  .refine(value => !/[\r\n]/.test(value), 'Invalid ETag')
export const pagination = {
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).default(0),
}
export const davTargetSchema = {
  accountId: objectId
    .optional()
    .describe(
      'Groupware account for endpoint targets when several fit; collections and objects imply their account.',
    ),
  collectionId: objectId.optional(),
  objectId: objectId.optional(),
  endpoint: z.enum(['home', 'principal', 'principals', 'inbox', 'outbox', 'trash']).optional(),
  relativePath: z.string().min(1).max(1000).optional(),
}
export const davReadSchema = {
  ...davTargetSchema,
  method: z.enum(['GET', 'OPTIONS', 'PROPFIND', 'REPORT', 'FREEBUSY']).default('PROPFIND'),
  body: z.string().max(200_000).default(''),
  depth: z.enum(['0', '1']).default('0'),
}
export const davWriteSchema = {
  ...davTargetSchema,
  method: z.enum(['MKCALENDAR', 'MKCOL', 'PROPPATCH', 'POST', 'DELETE', 'ACL', 'LOCK', 'UNLOCK']),
  body: z.string().max(200_000).default(''),
  etag: etag.optional(),
  lockToken: z
    .string()
    .max(512)
    .regex(/^<?(?:opaquelocktoken:|urn:uuid:)[A-Za-z0-9:._-]+>?$/)
    .optional(),
  confirmCollectionDelete: z.boolean().default(false),
}
export const davPutSchema = {
  collectionId: objectId
    .optional()
    .describe('Creation destination; omit to use the saved default for this service. Omit for updates.'),
  id: objectId.optional(),
  etag: etag.optional(),
  data: z.string().min(1).max(2_000_000),
}
