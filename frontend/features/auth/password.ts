// The server's rule for a new password, shown wherever one is set. It needs `minimum` characters:
// 15 for an account without a second factor, 8 with a passkey or two-step sign-in (the profile's and
// a reset link's `passwordMinLength`). The server also refuses a common password, and says why.
export const passwordRule = (minimum?: number | null) =>
  `At least ${minimum ?? 15} characters, and not a common password. A passphrase works well.`
