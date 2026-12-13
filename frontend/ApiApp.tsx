// The app over a running Postroom backend: the opt-in API mode (App.tsx stays on fixture data).
//
// - macOS: `nsh run ApiApp.tsx --target macos`. Sign in asks for the server first.
// - Web: `nsh package --target web ApiApp.tsx`, served by scripts/live-proxy.ts on the backend's
//   POSTROOM_PUBLIC_URL, which forwards the API to the backend.
import { mount } from 'nsh'
import { connect, serverConnection } from './connect'
import { AppWindow } from './shell/AppWindow'

mount(AppWindow, connect(serverConnection()))
