# Agent rules

deploy: staged

Mediatheka is developed in public. This file is public too: it names no private host, account or path. The private delivery procedure lives in the maintainer's private infrastructure notes for the Mediatheka test instance.

## Branches
- The private checkout's `main` tracks `development` on the private forge. A push there builds and tests the private development image (`.gitea/workflows/dev.yml`).
- `main` on GitHub is public and accepts only signed commits. Only the maintainer signs and pushes it. Agents never push to GitHub.
- An agent working in the maintainer's own session commits on private `main` and pushes it to `development`.
- Private `development` and public `main` are one history. Every commit on it carries the maintainer's signature; work under any other identity stays on its own branch until the maintainer's session integrates it.

## History
- Linear history, no merge commits.
- No internal issue numbers, private hosts or agent attribution in commits, code comments or docs.

## Checks before pushing
- Server (`server/`): `bun run lint`, `bun run typecheck`, `bun run test`. After a schema change run `bun run db:generate` and commit the migration with it; hand-written migration SQL is rejected.
- Web UI (`frontend/`): `npm run lint`, `node --test tests/*.mjs`, `npm run check:reachability`, `npm run build`.
- `node scripts/test-unraid-template.mjs` and `bash contract/replay.sh` (see `contract/README.md`).
- `/api` and `/media` response shapes are a contract with the browser extensions and the Jellyfin plugin: extend them, never change them silently.

## Delivery
- Staging is the maintainer's test instance, which follows the development image. Installing a build there is done by the maintainer or his own session.
- Edge: every push to public `main` that passes the Server workflow gets its edge prerelease from the Edge workflow. Never create edge tags or releases by hand.
- Pushes to public `main` go one at a time: wait for Server to finish before the next push. A commit that is no longer the head when its publish job starts fails by design.
- Stable releases need one manual step, the maintainer's 👍 on the release request. Agents never react to, open or close a request.
  - The Release workflow opens a request for the newest edge after the Edge workflow and publishes an approved one on its next scheduled run, every 15 minutes. It continues an interrupted promotion the same way.
  - Closing a request cancels that edge. The workflow itself closes a request without 👍 when a newer edge exists or its text is outdated.
  - A request with 👍 is never closed unpublished. If it cannot be published, the cause is written on it once and that run fails; later runs with the same cause only warn. Close the request when it is obsolete.
  - Fallback for the maintainer: start the workflow on `main` with an edge tag to request it, or with an issue number to publish it. The next scheduled run closes a request for an older edge unless it has the 👍.
  - GitHub can delay or drop scheduled runs and disables them after 60 days without repository activity. Enable the workflow again on the Actions page.
- GitHub may refuse the release tag when workflow files changed after the edge build. The maintainer then creates the tag named in the error as a lightweight tag on the edge commit; the next scheduled run continues.
- After changing `scripts/release.py` or the Release workflow, run `python3 scripts/test-release.py`.
