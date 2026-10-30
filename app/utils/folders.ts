export interface FolderSource {
  path: string
  name: string
  delimiter?: string
  selectable?: number | boolean
  indexed: number
  unread?: number
  id?: number
  special_use?: string | null
}
export interface FolderNode extends FolderSource {
  children: FolderNode[]
  synthetic?: boolean
}
export function folderTree(folders: FolderSource[]): FolderNode[] {
  const nodes = new Map<string, FolderNode>()
  const roots: FolderNode[] = []
  for (const folder of folders) nodes.set(folder.path, { ...folder, children: [] })
  for (const folder of folders) {
    const delimiter = folder.delimiter || '/'
    const parts = folder.path.split(delimiter)
    for (let depth = 1; depth < parts.length; depth++) {
      const path = parts.slice(0, depth).join(delimiter)
      if (!nodes.has(path)) {
        nodes.set(path, {
          path,
          name: parts[depth - 1]!,
          delimiter,
          indexed: 0,
          selectable: false,
          synthetic: true,
          children: [],
        })
      }
    }
  }
  for (const node of nodes.values()) {
    const delimiter = node.delimiter || '/'
    const index = node.path.lastIndexOf(delimiter)
    const parent = index >= 0 ? nodes.get(node.path.slice(0, index)) : undefined
    if (parent) parent.children.push(node)
    else roots.push(node)
  }
  const sort = (items: FolderNode[]) => {
    items.sort(
      (a, b) =>
        Number(b.path.toLowerCase() === 'inbox') - Number(a.path.toLowerCase() === 'inbox') ||
        a.name.localeCompare(b.name),
    )
    for (const item of items) sort(item.children)
  }
  sort(roots)
  return roots
}
