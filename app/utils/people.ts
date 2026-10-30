export function personHue(value: string) {
  let hash = 0
  for (const char of value.toLowerCase()) hash = (hash * 31 + char.charCodeAt(0)) % 360
  return { '--avatar-h': hash }
}
export function personInitials(value: string) {
  return (
    value
      .replace(/<.*>/g, '')
      .replaceAll('"', '')
      .split(/[\s@]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map(part => part[0])
      .join('')
      .toUpperCase() || '?'
  )
}
