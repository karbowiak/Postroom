import { View } from 'nsh'

/**
 * Setting rows inside a padded group, `.setting-rows-form`: the first row's top line is tucked
 * away (clipped) as `.setting-group-body > :first-child > .setting-row:first-child` does.
 */
export function Rows(props: { children?: any }) {
  return <View class="overflow-hidden"><View class="mt-[-1px]">{props.children}</View></View>
}
