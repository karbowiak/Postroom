# Agent guide

Use this guide when working on Postroom in this checkout.

## Checkout

- Work in the current checkout. Create or switch to another Git worktree only if the user explicitly requests or approves it for this task. This also applies to tools and agents that create worktrees.
- Check the workspace state and preserve concurrent changes.
- Run the checks relevant to the change. See [Backend development](docs/development.md).

## Backend

- Resolve the Postroom user from the authenticated identity or durable job. Keep provider account IDs and user data scoped to that user.
- Route provider connections through the shared outbound policy. Use the existing secret storage for credentials. Keep secrets, tokens and provider payloads out of logs.
- Use bound SQL parameters. Add a numbered migration to the appropriate directory when changing an applied schema.
- Keep HTTP request and response types in Rust and register operations with the OpenAPI contract. Document wire types, auth and errors with the route.

## Verification and documentation

- Test with disposable data directories, synthetic accounts and local fixtures. Keep real provider writes and real recipients out of verification.
- Keep data directories, passwords and tokens out of commits. Keep real message content out of test output and screenshots.
- Follow the house style. Keep commands and API names exact, and update the README links when adding or removing docs. [Documentation style](docs/STYLE.md)
