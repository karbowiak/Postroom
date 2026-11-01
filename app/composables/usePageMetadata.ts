import { privateRobots } from '../../shared/page-metadata'
import { pageMetadata } from '../utils/page-metadata'

export function usePageMetadata() {
  const route = useRoute()
  const page = computed(() => pageMetadata(route.path, route.query))
  useSeoMeta({
    title: () => page.value.title,
    description: () => page.value.description,
    ogTitle: () => page.value.title,
    ogDescription: () => page.value.description,
    ogType: 'website',
    twitterCard: 'summary',
    twitterTitle: () => page.value.title,
    twitterDescription: () => page.value.description,
    robots: privateRobots,
  })
}
