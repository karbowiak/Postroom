type RequestError = { data?: { message?: unknown }; message?: unknown }

/** Show the API's user-facing message, with an explicit fallback for network/unknown failures. */
export function requestErrorMessage(error: unknown, fallback: string, includeNativeMessage = false): string {
  const value = error as RequestError | null | undefined
  const candidates = [value?.data?.message, includeNativeMessage ? value?.message : undefined]
  return (
    candidates.find((message): message is string => typeof message === 'string' && !!message.trim()) ??
    fallback
  )
}
