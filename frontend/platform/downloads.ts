// Saving a file to the user's Downloads folder on a native host (an attachment's Download). nsh has
// no save dialog, so the file goes to ~/Downloads under its own name, numbered when that name is
// taken, as browsers do. It needs nsh.json's `homeDir` and `fs.write` grants (NOTES.md, nsh findings).
import { exists, writeFile } from 'fs/promises'
import { homedir } from 'os'

/** A file name without path separators or control characters, never empty. */
export function safeFileName(name: string) {
  const cleaned = name.replace(/[/\\:\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim()
  return cleaned || 'attachment'
}

/** `notes.txt`, then `notes (1).txt`, `notes (2).txt`… */
export function numberedName(name: string, n: number) {
  if (!n) return name
  const dot = name.lastIndexOf('.')
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`
}

/** Writes `bytes` to ~/Downloads under `name` (numbered when taken); resolves with the full path. */
export async function saveToDownloads(name: string, bytes: Uint8Array) {
  const folder = `${homedir()}/Downloads`
  const base = safeFileName(name)
  for (let n = 0; n < 1000; n++) {
    const path = `${folder}/${numberedName(base, n)}`
    if (await exists(path)) continue
    await writeFile(path, bytes)
    return path
  }
  throw new Error('Too many files with this name in Downloads.')
}
