type CopyFeedback = {
  success?: string
  icon?: string
  failure?: string
  onFailure?: () => void
}

export function useClipboardCopy() {
  const toast = useToast()
  return async function copy(text: string, feedback: CopyFeedback = {}) {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      if (feedback.onFailure) {
        feedback.onFailure()
      } else if (feedback.success || feedback.failure) {
        toast.add({ title: feedback.failure || 'Could not copy to the clipboard', color: 'warning' })
      }
      return false
    }
    if (feedback.success) toast.add({ title: feedback.success, icon: feedback.icon })
    return true
  }
}
