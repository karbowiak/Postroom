/** "Safari on iPhone" from a user-agent string, for the sessions list. First match wins. */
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
  if (!browser && !device) return { label: agent ? 'Unknown browser' : 'Script or API client', icon }
  return { label: [browser || 'Browser', device?.[1]].filter(Boolean).join(' on '), icon }
}
