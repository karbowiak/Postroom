// Writes Lucide icons into assets/icons/<name>.svg from the icon set the reference uses
// (@iconify-json/lucide, pinned below). Run from frontend/: bun scripts/add-icons.ts calendar-plus user-plus
import { existsSync, writeFileSync } from 'node:fs'

const source = 'https://cdn.jsdelivr.net/npm/@iconify-json/lucide@1.2.164/icons.json'
const names = process.argv.slice(2)
if (!names.length) throw new Error('Name the icons to add, e.g. bun scripts/add-icons.ts calendar-plus')
const data = await (await fetch(source)).json()
for (const name of names) {
  let id = name
  while (!data.icons[id] && data.aliases?.[id]) id = data.aliases[id].parent
  const icon = data.icons[id]
  if (!icon) { console.error(`unknown icon: ${name}`); process.exitCode = 1; continue }
  const file = new URL(`../assets/icons/${name}.svg`, import.meta.url)
  if (existsSync(file)) continue
  const size = data.width ?? 24
  writeFileSync(file, `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${icon.body}</svg>\n`)
  console.log(`added ${name}`)
}
