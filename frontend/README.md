# YouTube Archivar Frontend React

`index.html` builds modern UI from `src/new/main.tsx`. Classic UI is removed;
`/old` and `/old/*` return 404. `/new/*` bookmarks redirect to root routes.

- `src/new/`: pages, components, routes, styles and theme controls.
- `src/api/`: shared backend loaders, actions and API contracts.
- `src/pages/` and `src/components/`: retained API type declarations only;
  existing shared imports keep their paths.
- `src/configuration/`, `src/functions/`, `src/stores/`: shared configuration,
  helpers and state.
- `public/img/default-*`: frontend fallback and backend thumbnail placeholders.

## Hot reload on the test instance data

`mise run dev-test` (or `npm run dev:test`) starts the Vite dev server on
port 3000 (localhost and LAN) with hot reload and proxies `/api` and `/media` to
your test server. Put its URL and API token into `frontend/.env.local` (gitignored)
first:

```sh
ARCHIVAR_DEV_TARGET=https://test.example.com
ARCHIVAR_DEV_TOKEN=<token from your test server settings>
```

The dev server adds the token to proxied requests itself; it never reaches the
browser, and cookies are dropped in both directions. It is reachable on the LAN
by IP address or this machine's host name, and everyone who reaches it acts as
that account. Changes made in
the browser change the test server data. Plain `npm run dev` still expects a local
backend on port 8000.

Checks (existing npm toolchain):

```sh
npm run build
node --test tests/*.mjs
npm run lint
npm run check:reachability
```

`tests/classic-buttons.mjs` retired with classic markup and styles. Modern
button accessibility/action coverage remains in `tests/new-buttons.mjs` and
`tests/new-download-contract.mjs`. Rolling-window handler coverage now mounts
modern channel customization in `tests/channel-rolling-window.mjs`.
