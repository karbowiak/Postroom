import { z } from 'zod'
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server'

const encoded = z.string().min(1).max(262144)
const credential = {
  id: z.string().min(1).max(1024),
  rawId: z.string().min(1).max(1024),
  type: z.literal('public-key'),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  // Preserve additional browser extensions for the WebAuthn verifier without trusting their shape.
  clientExtensionResults: z.looseObject({
    appid: z.boolean().optional(),
    credProps: z.looseObject({ rk: z.boolean().optional() }).optional(),
    hmacCreateSecret: z.boolean().optional(),
  }),
}
/** Validate the JSON envelope before passing it to SimpleWebAuthn's cryptographic verification. */
export const registrationResponseSchema = z.object({
  ...credential,
  response: z.object({
    clientDataJSON: encoded,
    attestationObject: encoded,
    authenticatorData: encoded.optional(),
    transports: z.array(z.string().max(80)).max(20).optional(),
    publicKeyAlgorithm: z.number().int().optional(),
    publicKey: encoded.optional(),
  }),
}) satisfies z.ZodType<RegistrationResponseJSON>
export const authenticationResponseSchema = z.object({
  ...credential,
  response: z.object({
    clientDataJSON: encoded,
    authenticatorData: encoded,
    signature: encoded,
    userHandle: z.string().max(1024).optional(),
  }),
}) satisfies z.ZodType<AuthenticationResponseJSON>
