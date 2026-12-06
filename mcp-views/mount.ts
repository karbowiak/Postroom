import { connectView } from './bridge'
import { element } from './elements'
import './view.css'

export function mountView(
  heading: string,
  render: (result: Record<string, unknown>) => HTMLElement[],
  root = document.querySelector('main')!,
) {
  const content = element('div', 'content')
  content.setAttribute('aria-live', 'polite')
  const status = (message: string) => content.replaceChildren(element('p', 'status', message))
  root.replaceChildren(element('h1', '', heading), content)
  root.setAttribute('aria-label', `Postroom: ${heading}. Content comes from connected accounts.`)
  document.title = `${heading} · Postroom`
  status('Waiting for Postroom…')
  connectView(heading, root, result => content.replaceChildren(...render(result)), status)
}
