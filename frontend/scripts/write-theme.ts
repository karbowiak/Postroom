// Writes the generated light and dark theme from ui/palette.ts, and the interface sizes' and corner
// styles' Tailwind steps from ui/lookSteps.ts, into nsh.json.
// Run from frontend/: bun scripts/write-theme.ts
import { readFileSync, writeFileSync } from 'node:fs'
import { tailwindSteps } from '../ui/lookSteps'
import { postroomTheme } from '../ui/palette'

const file = new URL('../nsh.json', import.meta.url)
const config = JSON.parse(readFileSync(file, 'utf8'))
const { light, dark } = postroomTheme().cssVars
config.theme.cssVars = { ...config.theme.cssVars, light, dark }
config.tailwind = { ...config.tailwind, ...tailwindSteps() }
writeFileSync(file, JSON.stringify(config, null, 2) + '\n')
