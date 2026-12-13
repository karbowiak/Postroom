// The local live stack the opt-in live tests reach (tests/live-stack.test.tsx): the dev proxy's
// default origin and the backend mail fixture's synthetic, disposable sign-in. Nothing here is a
// real account; see NOTES.md, "Live stack".
export const liveStack = {
  server: 'http://127.0.0.1:4173',
  /** The same proxy by name: a fixture started for passkeys has `http://localhost:4173` as its public origin. */
  serverByName: 'http://localhost:4173',
  email: 'native-fixture@example.test',
  password: 'disposable-native-shell-login',
  /** The fixture's plain-text body. */
  body: 'Disposable Postroom fixture.',
}
