import * as css from 'css-tree'
export type ResourceKind = 'image' | 'font' | 'css'
export type StylesheetOptions = {
  /** Maps one reference to the value to emit: a data URL, a marker, a blank image or an approved URL. */
  reference: (value: string, kind: ResourceKind) => string
  allowExternal: boolean
  inline?: boolean
  /** Called once for each resource reference dropped with unparsed CSS. */
  omit: () => void
}
// Functions whose arguments the browser fetches. css-tree keeps a value it cannot parse,
// such as an escaped unquoted u\72l( or src(, as a Raw node that the rewriter cannot see.
const resourceFunction =
  /^(?:url|src|image|image-set|-webkit-image-set|cross-fade|-webkit-cross-fade|element|-moz-element)$/
const resourceText = (raw: string) =>
  /(?:url|src|image(?:-set)?|cross-fade|element)\s*\(/i.test(css.ident.decode(raw))
/** Unparsed CSS can hide a resource; a declaration or block item that holds Raw is dropped. */
function unparsed(node: css.CssNode, context: css.WalkContext, listed: boolean) {
  // Raw in a selector or a prelude is vetted by its rule below, or by escapedResource().
  if (node.type === 'Raw') return listed && !context.selector && !context.atrulePrelude ? node.value : null
  if (node.type === 'Declaration' && css.find(node.value, part => part.type === 'Raw')) {
    return css.generate(node.value)
  }
  // A selector or at-rule prelude cannot load anything, unless it spells a resource function.
  if ((node.type === 'Rule' || node.type === 'Atrule') && node.prelude?.type === 'Raw') {
    return resourceText(node.prelude.value) ? node.prelude.value : null
  }
  return null
}
// Last check on the generated sheet: every resource function must be one the walk rewrote,
// and the walk writes their names in plain lowercase. An escaped spelling means one slipped past.
function escapedResource(sheet: string) {
  let found = false
  css.tokenize(sheet, (type, start) => {
    if (type !== css.tokenTypes.Function && type !== css.tokenTypes.Url) return
    const raw = sheet.slice(start, sheet.indexOf('(', start))
    const name = css.ident.decode(raw).toLowerCase()
    if (resourceFunction.test(name) && raw !== name) found = true
  })
  return found
}
/** True when the at-rule must go: everything but an @import that consent turned into an approved URL. */
function droppedAtrule(node: css.Atrule, options: StylesheetOptions) {
  if (!['import', 'charset', 'namespace'].includes(node.name)) return false
  if (node.name !== 'import' || !node.prelude) return true
  const link = css.find(node.prelude, part => part.type === 'Url' || part.type === 'String')
  if (!link || (link.type !== 'Url' && link.type !== 'String')) return true
  const url = options.reference(link.value, 'css')
  if (!options.allowExternal || !/^https?:/.test(url)) return true
  link.value = url
  return false
}
function resourceValue(node: css.CssNode, context: css.WalkContext) {
  if (node.type === 'Url') return true
  return (
    node.type === 'String' &&
    !!context.function &&
    /^(?:url|src|image|(?:-webkit-)?image-set)$/i.test(context.function.name)
  )
}
/** Sanitizes one stylesheet or style attribute. Any parse failure yields an empty sheet. */
export function sanitizeStylesheet(value: string, options: StylesheetOptions) {
  if (value.length > 128 * 1024) return ''
  try {
    const ast = css.parse(value, {
      context: options.inline ? 'declarationList' : 'stylesheet',
      parseCustomProperty: true,
    })
    css.walk(ast, {
      enter(
        this: css.WalkContext,
        node: css.CssNode,
        item: css.ListItem<css.CssNode>,
        list: css.List<css.CssNode>,
      ) {
        const hidden = unparsed(node, this, !!item)
        if (hidden !== null) {
          if (!item || !list) throw new Error('Unparsed CSS')
          if (resourceText(hidden)) options.omit()
          list.remove(item)
          return this.skip
        }
        if (node.type === 'Function' || node.type === 'Atrule') {
          node.name = css.ident.decode(node.name).toLowerCase()
        }
        if (node.type === 'Declaration') node.property = css.ident.decode(node.property)
        const dropped =
          (node.type === 'Atrule' && droppedAtrule(node, options)) ||
          (node.type === 'Declaration' && /^(?:behavior|-moz-binding)$/i.test(node.property))
        if (dropped && item && list) list.remove(item)
        if (dropped || (node.type === 'Atrule' && node.name === 'import')) return this.skip
        if ((node.type === 'Url' || node.type === 'String') && resourceValue(node, this)) {
          node.value = options.reference(node.value, this.atrule?.name === 'font-face' ? 'font' : 'image')
        }
      },
    })
    // CSS is emitted only inside controlled style elements/attributes. Escape
    // raw '<' so CSS strings cannot terminate a style element in the HTML parser.
    const sheet = css.generate(ast).replace(/</g, '\\3c ')
    return escapedResource(sheet) ? '' : sheet
  } catch {
    return ''
  }
}
