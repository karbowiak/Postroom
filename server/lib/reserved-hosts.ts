/**
 * RFC 6761 reserves the `.invalid` top-level domain: such a name never resolves, so no real mail or
 * DAV service uses one. Synthetic fixtures, such as the screenshot and verification accounts, do, and
 * background sync and IMAP listeners leave those services alone instead of logging failures.
 */
export function reservedTestHost(host: string) {
  return /(?:^|\.)invalid$/.test(host.trim().toLowerCase().replace(/\.$/, ''))
}

/** The same check for a service URL, such as a CalDAV or CardDAV address. */
export function reservedTestUrl(url: string) {
  try {
    return reservedTestHost(new URL(url).hostname)
  } catch {
    return false
  }
}
