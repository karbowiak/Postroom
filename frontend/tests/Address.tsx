// Test entry: the shell plus a readout of the page address, to check web address sync.
import { mount, platform, signal, Text, UrlScheme, View } from 'nsh'
import { connect } from '../connect'
import { Root } from '../shell/Root'

function AddressProbe() {
  const address = signal('')
  return <View class="flex-1">
    <View role="button" accessibilityLabel="Read address" onPress={() => address.set(platform.os + ' ' + (UrlScheme.url() ?? 'none'))}>
      <Text>Read address</Text>
    </View>
    <Text>{'address: ' + address()}</Text>
    <Root {...connect({ mode: 'fixtures' })} />
  </View>
}

mount(AddressProbe)
