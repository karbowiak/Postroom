const postNordWeights = [8, 6, 4, 2, 3, 5, 9, 7]
function s10(number: string) {
  if (!/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(number)) return false
  const sum = postNordWeights.reduce((total, weight, i) => total + weight * Number(number[i + 2]), 0)
  const check = 11 - (sum % 11)
  return Number(number[10]) === (check === 10 ? 0 : check === 11 ? 5 : check)
}

function sscc(number: string) {
  if (!/^\d{18}$/.test(number)) return false
  const sum = [...number].slice(0, -1).reduce((total, digit, i) => total + Number(digit) * (i % 2 ? 1 : 3), 0)
  return (sum + Number(number.at(-1))) % 10 === 0
}

function ups(number: string) {
  if (!/^1Z[A-Z0-9]{15}\d$/.test(number)) return false
  const sum = [...number.slice(2, -1)].reduce((total, char, i) => {
    const digit = /[A-Z]/.test(char) ? (char.charCodeAt(0) - 63) % 10 : Number(char)
    return total + digit * (i % 2 ? 2 : 1)
  }, 0)
  return (sum + Number(number.at(-1))) % 10 === 0
}

// Exact carrier hosts and their public tracking routes. A route may carry only the parcel number.
const carriers = [
  {
    name: 'PostNord',
    label: /^post\s?nord(?: a\/s)?$/i,
    host: 'www.postnord.dk',
    path: /^(?:\/en)?\/(?:tools|varktojer)\/track-(?:and-)?trace\/?$/,
    key: 'shipmentId',
    number: (value: string) => s10(value) || sscc(value),
  },
  {
    name: 'UPS',
    label: /^(?:ups|united parcel service)$/i,
    host: 'www.ups.com',
    path: /^\/track\/?$/,
    key: 'tracknum',
    number: ups,
  },
]

export function parseCardTrackingUrl(raw: unknown, carrier?: string, trackingNumber?: string) {
  if (typeof raw !== 'string' || raw.length > 256 || !raw.startsWith('https://')) return
  const url = URL.parse(raw)
  if (!url || url.href !== raw || url.username || url.password || url.port || url.hash) return
  const rule = carriers.find(item => url.hostname === item.host && item.path.test(url.pathname))
  if (!rule || (carrier && !rule.label.test(carrier))) return
  const number = url.searchParams.get(rule.key)
  if (!number || url.searchParams.size !== 1 || !rule.number(number)) return
  if (trackingNumber && number !== trackingNumber.replace(/\s+/g, '').toUpperCase()) return
  return { carrier: rule.name, trackingNumber: number, trackingUrl: raw }
}
