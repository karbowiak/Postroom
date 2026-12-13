// Test entry: the shell over a generated 5,000-message mailbox.
import { mount } from 'nsh'
import { largeStore } from '../fixtures/largeMailbox'
import { AppWindow } from '../shell/AppWindow'
import { connect } from '../connect'

mount(AppWindow, connect({ mode: 'fixtures', store: largeStore(5000) }))
