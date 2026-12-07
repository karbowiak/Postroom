/** "Safari on iPhone" from a user-agent string, for session and device lists. First match wins. */
const browsers: [RegExp, string][] = [
  [/Edg\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/Firefox\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
]
const devices: [RegExp, string, string][] = [
  [/iPhone/, 'iPhone', 'i-lucide-smartphone'],
  [/iPad/, 'iPad', 'i-lucide-tablet'],
  [/Android/, 'Android', 'i-lucide-smartphone'],
  [/Mac OS X|Macintosh/, 'macOS', 'i-lucide-laptop'],
  [/Windows/, 'Windows', 'i-lucide-laptop'],
  [/Linux/, 'Linux', 'i-lucide-laptop'],
]
export function describeUserAgent(agent: string) {
  const browser = browsers.find(([pattern]) => pattern.test(agent))?.[1]
  const device = devices.find(([pattern]) => pattern.test(agent))
  const icon = device?.[2] || 'i-lucide-monitor'
  const system = device?.[1] || null
  if (!browser && !device) return { label: agent ? 'Unknown browser' : 'Script or API client', icon, system }
  return { label: [browser || 'Browser', system].filter(Boolean).join(' on '), icon, system }
}
