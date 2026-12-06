import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'
import { mcpViews, type McpView } from '../shared/mcp-views'

const root = fileURLToPath(new URL('../mcp-views', import.meta.url))

async function buildView(view: McpView) {
  const result = await build({
    root,
    configFile: false,
    tsconfig: './tsconfig.json',
    publicDir: false,
    logLevel: 'warn',
    build: { write: false, modulePreload: false },
    plugins: [
      {
        name: 'postroom-mcp-view',
        transformIndexHtml: {
          order: 'pre',
          handler: () => [
            {
              tag: 'script',
              attrs: { type: 'module' },
              injectTo: 'body',
              children: `import { mountView } from '/mount.ts'
                import { render } from '/${view}.ts'
                mountView(${JSON.stringify(mcpViews[view])}, render)`,
            },
          ],
        },
      },
      viteSingleFile(),
    ],
  })
  const files = Array.isArray(result)
    ? result.flatMap(item => item.output)
    : 'output' in result
      ? result.output
      : []
  const [html] = files
  if (files.length !== 1 || html?.type !== 'asset' || typeof html.source !== 'string') {
    throw new Error(`The MCP view ${view} must build to one HTML asset.`)
  }
  return html.source
}

export async function buildMcpViews() {
  const views = Object.keys(mcpViews) as McpView[]
  return await Promise.all(views.map(async view => [view, await buildView(view)] as const))
}

export async function writeMcpViews(output: string) {
  const views = await buildMcpViews()
  await mkdir(output, { recursive: true })
  await Promise.all(views.map(([view, html]) => writeFile(resolve(output, `${view}.html`), html)))
}

if (import.meta.main) await writeMcpViews(process.argv[2] ?? 'server/assets/mcp-views')
