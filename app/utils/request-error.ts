function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
}
export function requestErrorStatus(error: unknown): number | undefined {
  const value = record(error)
  const status = value?.statusCode ?? value?.status
  return typeof status === 'number' ? status : undefined
}

/** Show the API's user-facing message, with an explicit fallback for network/unknown failures. */
export function requestErrorMessage(error: unknown, fallback: string, includeNativeMessage = false): string {
  const value = record(error)
  const data = record(value?.data)
  const issues = record(data?.data)?.issues
  const issue = Array.isArray(issues) ? record(issues[0])?.message : undefined
  const candidates = [issue, data?.message, includeNativeMessage ? value?.message : undefined]
  return (
    candidates.find((message): message is string => typeof message === 'string' && !!message.trim()) ??
    fallback
  )
}
