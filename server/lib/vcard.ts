// A small, lossless vCard reader and writer. Lines that are not edited are written back byte for byte;
// general-purpose parsers (ical.js included) normalise dates, mangle text time zones and reorder groups,
// which would quietly change contacts that Nextcloud and phones share.
import { CUSTOM_PROPERTY, type ContactField, type FieldShape, fieldSpec } from '../../shared/contact-fields'

export type VcardLine = {
  group: string
  /** Lower-case property name. */
  name: string
  /** Lower-case parameter names; values keep their case. */
  params: Record<string, string[]>
  /** The raw, still-escaped value. */
  value: string
  /** The unfolded source line, reused when the property is not edited. */
  raw?: string
}

export function unfold(data: string) {
  return data.replace(/\r?\n[ \t]/g, '').split(/\r?\n/)
}

/** Splits at `separator` outside double quotes. */
function splitOutsideQuotes(text: string, separator: string) {
  const parts: string[] = []
  let current = ''
  let quoted = false
  for (const char of text) {
    if (char === '"') quoted = !quoted
    if (char === separator && !quoted) {
      parts.push(current)
      current = ''
    } else {
      current += char
    }
  }
  parts.push(current)
  return parts
}

export function parseLine(raw: string): VcardLine | null {
  let quoted = false
  let colon = -1
  for (let index = 0; index < raw.length; index++) {
    if (raw[index] === '"') quoted = !quoted
    if (raw[index] === ':' && !quoted) {
      colon = index
      break
    }
  }
  if (colon < 0) return null
  const [head, ...paramParts] = splitOutsideQuotes(raw.slice(0, colon), ';')
  const dot = head!.lastIndexOf('.')
  const params: Record<string, string[]> = {}
  for (const part of paramParts) {
    const equals = part.indexOf('=')
    // vCard 2.1 style bare parameters (`TEL;CELL:`) are TYPE values.
    const key = equals < 0 ? 'type' : part.slice(0, equals).toLowerCase()
    const values = splitOutsideQuotes(equals < 0 ? part : part.slice(equals + 1), ',').map(value =>
      value.replace(/^"|"$/g, ''),
    )
    params[key] = [...(params[key] || []), ...values]
  }
  return {
    group: dot < 0 ? '' : head!.slice(0, dot),
    name: head!.slice(dot + 1).toLowerCase(),
    params,
    value: raw.slice(colon + 1),
    raw,
  }
}

export function parseVcard(data: string) {
  const lines = unfold(data).filter(line => line.trim())
  const body: VcardLine[] = []
  for (const line of lines) {
    const parsed = parseLine(line)
    if (!parsed) continue
    if ((parsed.name === 'begin' || parsed.name === 'end') && parsed.value.toLowerCase() === 'vcard') continue
    body.push(parsed)
  }
  return body
}

/** Folds at 75 octets without splitting a UTF-8 sequence, as RFC 6350 asks. */
function fold(line: string) {
  const encoder = new TextEncoder()
  if (encoder.encode(line).length <= 75) return line
  const out: string[] = []
  let current = ''
  let size = 0
  for (const char of line) {
    const width = encoder.encode(char).length
    if (size + width > (out.length ? 74 : 75)) {
      out.push(current)
      current = ''
      size = 0
    }
    current += char
    size += width
  }
  out.push(current)
  return out.join('\r\n ')
}

function paramValue(value: string) {
  return /[:;,"]/.test(value) ? `"${value.replaceAll('"', "'")}"` : value
}

export function formatLine(line: VcardLine) {
  if (line.raw !== undefined) return fold(line.raw)
  const head = `${line.group ? `${line.group}.` : ''}${line.name.toUpperCase()}`
  const params = Object.entries(line.params)
    .filter(([, values]) => values.length)
    .map(([key, values]) => `;${key.toUpperCase()}=${values.map(paramValue).join(',')}`)
    .join('')
  return fold(`${head}${params}:${line.value}`)
}

export function serializeVcard(lines: VcardLine[]) {
  return ['BEGIN:VCARD', ...lines.map(formatLine), 'END:VCARD', ''].join('\r\n')
}

const escapeText = (value: string) =>
  value
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/[,;]/g, match => `\\${match}`)
const escapeLoose = (value: string) => value.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n')
export function unescapeText(value: string) {
  return value.replace(/\\([\\,;nN])/g, (_, char: string) => (char === 'n' || char === 'N' ? '\n' : char))
}
/** Splits at separators that are not escaped. */
function splitEscaped(value: string, separator: ',' | ';') {
  const parts: string[] = []
  let current = ''
  for (let index = 0; index < value.length; index++) {
    const char = value[index]!
    if (char === '\\' && index + 1 < value.length) {
      current += char + value[index + 1]
      index++
    } else if (char === separator) {
      parts.push(current)
      current = ''
    } else {
      current += char
    }
  }
  parts.push(current)
  return parts
}

export function decodeValue(value: string, shape: FieldShape): string[] {
  if (shape === 'structured') return splitEscaped(value, ';').map(unescapeText)
  if (shape === 'list') return splitEscaped(value, ',').map(unescapeText).filter(Boolean)
  return [unescapeText(value)]
}

export function encodeValue(value: string[], shape: FieldShape) {
  if (shape === 'structured') return value.map(escapeText).join(';')
  if (shape === 'list') return value.map(escapeText).join(',')
  return shape === 'uri' ? escapeLoose(value[0] || '') : escapeText(value[0] || '')
}

/** vCard 3.0 writes `19900102` or `--0102`; the app always sees `1990-01-02` or `--01-02`. */
export function normalizeDate(value: string) {
  const full = value.match(/^(\d{4})-?(\d{2})-?(\d{2})(?:T.*)?$/)
  if (full) return `${full[1]}-${full[2]}-${full[3]}`
  const yearless = value.match(/^--(\d{2})-?(\d{2})$/)
  return yearless ? `--${yearless[1]}-${yearless[2]}` : value
}

/** Properties the editor never touches: identity, photo, keys and sync bookkeeping. */
const HIDDEN = new Set([
  'version',
  'prodid',
  'uid',
  'rev',
  'fn',
  'photo',
  'logo',
  'sound',
  'key',
  'clientpidmap',
  'x-ablabel',
  'kind',
  'member',
  'source',
  'name',
  'profile',
  'label',
  'sort-string',
  'x-abuid',
  'x-abshowas',
])
export function isEditable(line: VcardLine) {
  return !HIDDEN.has(line.name) && !!fieldSpec(line.name)
}

const lowerTypes = (line: VcardLine) =>
  (line.params.type || []).flatMap(type => type.split(',')).map(type => type.toLowerCase())

/** The card's editable properties, in order, with Apple/Nextcloud X-ABLabel labels attached. */
export function readFields(lines: VcardLine[]): ContactField[] {
  const labels = new Map(
    lines
      .filter(line => line.name === 'x-ablabel' && line.group)
      .map(line => [line.group.toLowerCase(), unescapeText(line.value).replace(/^_\$!<(.*)>!\$_$/, '$1')]),
  )
  return lines.flatMap((line, index) => {
    if (!isEditable(line)) return []
    const spec = fieldSpec(line.name)!
    const types = lowerTypes(line)
    let value = decodeValue(line.value, spec.shape)
    if (spec.input === 'date') value = [normalizeDate(value[0] || '')]
    return [
      {
        id: String(index),
        name: line.name,
        types: types.filter(type => type !== 'pref'),
        pref: types.includes('pref') || line.params.pref !== undefined,
        label: labels.get(line.group.toLowerCase()) || '',
        value,
      },
    ]
  })
}

function sameValue(a: string[], b: string[]) {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

function fieldValue(field: ContactField) {
  const spec = fieldSpec(field.name)!
  const value = field.value.map(part => part.replace(/\r\n?/g, '\n'))
  if (spec.shape === 'structured') return value
  if (spec.shape === 'list') return value.map(item => item.trim()).filter(Boolean)
  return [spec.input === 'textarea' ? value[0] || '' : (value[0] || '').trim()]
}

function isBlank(field: ContactField) {
  return fieldValue(field).every(part => !part.trim())
}

/**
 * Replaces the card's editable properties with `fields`. Untouched lines keep their exact text; edited ones
 * keep their other parameters; removed ones go, and with them their X-ABLabel lines.
 */
export function writeFields(lines: VcardLine[], fields: ContactField[]) {
  const incoming = new Map(fields.filter(field => field.id !== undefined).map(field => [field.id!, field]))
  const usedGroups = new Set(lines.map(line => line.group.toLowerCase()).filter(Boolean))
  let groupCounter = 0
  const newGroup = () => {
    let group: string
    do group = `item${++groupCounter}`
    while (usedGroups.has(group))
    usedGroups.add(group)
    return group
  }
  const labelled = new Set<string>()
  const labelLines = new Map(
    lines
      .filter(line => line.name === 'x-ablabel' && line.group)
      .map(line => [line.group.toLowerCase(), line]),
  )
  const out: VcardLine[] = []

  const emit = (field: ContactField, original?: VcardLine) => {
    if (isBlank(field)) return
    const spec = fieldSpec(field.name)!
    const value = fieldValue(field)
    let group = original?.group || ''
    const label = field.label.trim()
    if (label && !group) group = newGroup()
    const types = [...new Set(field.types.map(type => type.trim().toLowerCase()).filter(Boolean))]
    const originalTypes = original ? lowerTypes(original) : []
    const unchanged =
      original &&
      sameValue(readFields([original])[0]?.value || [], value) &&
      sameValue(
        originalTypes.filter(type => type !== 'pref'),
        types,
      ) &&
      originalTypes.includes('pref') === field.pref
    if (unchanged) {
      out.push(original)
    } else {
      const params = { ...original?.params }
      delete params.pref
      const typeList = field.pref ? [...types, 'pref'] : types
      if (typeList.length) params.type = typeList
      else delete params.type
      // A rewritten date is plain ISO; the old VALUE/encoding hints may no longer match.
      if (spec.input === 'date') delete params.value
      out.push({ group, name: field.name, params, value: encodeValue(value, spec.shape) })
    }
    if (label && group) {
      labelled.add(group.toLowerCase())
      const before = labelLines.get(group.toLowerCase())
      out.push(
        before && unescapeText(before.value) === label
          ? before
          : { group, name: 'x-ablabel', params: {}, value: escapeText(label) },
      )
    }
  }

  lines.forEach((line, index) => {
    if (line.name === 'x-ablabel') return
    if (!isEditable(line)) {
      out.push(line)
      return
    }
    const field = incoming.get(String(index))
    if (field && field.name === line.name) emit(field, line)
  })
  for (const field of fields) {
    const original = field.id === undefined ? undefined : lines[Number(field.id)]
    if (!original || !isEditable(original) || original.name !== field.name) {
      emit({ ...field, name: fieldSpec(field.name) ? field.name : CUSTOM_PROPERTY })
    }
  }
  // Labels of hidden properties (a labelled PHOTO, say) stay as they were.
  const hiddenGroups = new Set(
    lines
      .filter(line => line.group && line.name !== 'x-ablabel' && !isEditable(line))
      .map(line => line.group.toLowerCase()),
  )
  for (const line of lines) {
    const group = line.group.toLowerCase()
    if (line.name === 'x-ablabel' && hiddenGroups.has(group) && !labelled.has(group)) out.push(line)
  }
  return out
}

export function setProperty(lines: VcardLine[], name: string, value: string, params = {}) {
  const index = lines.findIndex(line => line.name === name)
  const line: VcardLine = { group: '', name, params, value }
  if (index < 0) lines.push(line)
  else lines[index] = line
}
