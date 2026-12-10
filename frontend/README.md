# YouTube Archivar web UI

`index.html` builds the web UI from `src/new/main.tsx`. `/new/*` bookmarks redirect to
the root routes.

- `src/new/`: pages, components, routes, styles and theme controls.
- `src/api/`: shared server API loaders, actions and contracts.
- `src/pages/` and `src/components/`: retained API type declarations only;
  existing shared imports keep their paths.
- `src/configuration/`, `src/functions/`, `src/stores/`: shared configuration,
  helpers and state.
- `public/img/default-*`: placeholder images for the web UI and the server's thumbnails.
- `public/favicon/`: the icons, rendered from `logo.svg` and `maskable.svg` (see below).

## Hot reload on the test server's data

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
the browser change the test server data. Plain `npm run dev` expects a local
server on port 8000.

Checks (existing npm toolchain):

```sh
npm run build
node --test tests/*.mjs
npm run lint
npm run check:reachability
```

## Icons

`public/favicon/logo.svg` is the single source of the icons; `maskable.svg` places the same
symbol in the safe zone of a full-bleed maskable icon. ImageMagick 7 with librsvg renders
them; run in `public/favicon/`:

```sh
magick -background none -density 1536 logo.svg -resize 16x16 -depth 8 -strip favicon-16x16.png
magick -background none -density 1536 logo.svg -resize 32x32 -depth 8 -strip favicon-32x32.png
magick -background none -density 1536 logo.svg -resize 180x180 -depth 8 -strip apple-touch-icon.png
magick -background none -density 1536 logo.svg -resize 192x192 -depth 8 -strip android-chrome-192x192.png
magick -background none -density 1536 logo.svg -resize 512x512 -depth 8 -strip android-chrome-512x512.png
magick -background none -density 1536 maskable.svg -resize 512x512 -depth 8 -strip maskable-512x512.png
magick -background none -density 1536 logo.svg -define icon:auto-resize=48,32,16 favicon.ico
```
