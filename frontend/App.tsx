// The app over fixture data. ApiApp.tsx is the same app over a running backend (opt-in):
//
// - On the web it talks to the page's own origin (scripts/live-proxy.ts serves it).
// - On a native host, Sign in asks for the server first and saves it (features/auth/server.ts).
//
// Fixture data starts signed in. fixtures/auth.ts starts a store at Sign in instead.
import { mount } from 'nsh'
import { connect } from './connect'
import { AppWindow } from './shell/AppWindow'

mount(AppWindow, connect({ mode: 'fixtures' }))
