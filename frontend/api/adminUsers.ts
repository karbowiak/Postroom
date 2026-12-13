// Admin user IDs: `UserSummary.id` is a decimal string, while the contract types the
// /api/admin/users/{id} path parameter as an integer. The backend asks to keep the string, since a
// JS number loses precision past 2^53. The client writes path parameters into the URL as text, so the
// string goes through unchanged; this is the one place that bridges the two types.

/** The path parameter for /api/admin/users/{id} from a user's string ID. */
export function adminUserId(id: string): number {
  if (!/^\d+$/.test(id)) throw new Error(`Not a user ID: ${id}`)
  return id as unknown as number
}
