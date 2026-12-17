# Decisions

Choices made while building Daily Cut, with the reason for each. Newest phase at the top.

## Phase 0: Repo setup

### What was removed, and why
The editor stores projects and media on the device (IndexedDB and OPFS), so none of OpenCut's server-side services are needed to run it.

- **Marketing site:** landing page, blog, changelog, roadmap, sponsors, contributors, brand, privacy and terms pages, RSS and sitemap. `/` now redirects to `/projects`.
- **Accounts and storage services:** better-auth, Postgres (Drizzle schema and migrations), Upstash Redis rate limiting, `docker-compose.yml` and the Dockerfile.
- **Third-party scripts:** the Databuddy analytics script (it used OpenCut's own client ID, so it would have reported usage of this app to them), Vercel BotID, and the dev-only react-scan script loaded from unpkg.
- **OpenCut community UI:** the feedback button, Discord link, editor welcome dialog, changelog pop-up, and OpenCut's GitHub issue templates and community files.
- **Unused dependencies:** the packages above, plus react-icons and four rehype plugins, which only the removed pages used.

### Configuration
- **No environment variables are required.** `src/env/web.ts` keeps only `NODE_ENV`, an optional `NEXT_PUBLIC_SITE_URL` and an optional `FREESOUND_API_KEY`. Without that key, `/api/sounds/search` returns a 503 with an explanation and the rest of the editor works.
- **Search engines are blocked** (`robots.txt` disallows everything, metadata sets `noindex`) because this is a personal app.
- **Branding:** the visible name is "Daily Cut", with a new logo and app icons (`public/icons/icon.svg` is the source; PNGs and the favicon are generated from it). The internal workspace package is now `@daily-cut/web`. The Cloudflare worker name in both `wrangler.jsonc` files is now `daily-cut`. Internal identifiers such as the `opencut-wasm` package and IndexedDB database names are unchanged, to avoid breaking storage.
- **CI** builds once on Linux with no placeholder secrets. It no longer builds the Rust/WASM core, because the web app uses the published `opencut-wasm` npm package.
- **Bun** is pinned to 1.4.4 (`packageManager` and CI), which is the version the lockfile was regenerated with.

### Upstream bugs fixed
The archived upstream code did not pass `next build`. These were real bugs, not just type complaints:

- `src/actions/keybindings/persistence.ts` imported `isShortcutKey` and `isActionWithOptionalArgs`, which didn't exist, so saved custom shortcuts couldn't be loaded or imported. Both are now implemented, in `actions/keybinding.ts` and `actions/definitions.ts`. The second has a compile-time check that fails if a new action needing arguments is added without updating it.
- The storage migrations (`services/storage/migrations/runner.ts`, `v1-to-v2.ts`) and sticker provider registration called the IndexedDB adapter and the registry with positional arguments after both had switched to named arguments. This would break opening projects saved by older versions.
- TypeScript 6 checks side-effect imports, so `src/types/css.d.ts` declares `*.css` imports.

### Verification
- `next build` passes with no `.env` file at all.
- `scripts/smoke-export.cjs` (Playwright) creates a project, imports a clip, adds it to the timeline and exports. The exported file is a 1080×1920, 30 fps H.264 MP4 with audio. It decodes cleanly and its frames are correct.

### Known issues carried forward
- **Four unit test files fail to load under `bun test`.** They import the `opencut-wasm` package, which can't be loaded by Bun's test runner (`__wbindgen_start is not a function`). This is upstream behaviour and not caused by this phase; the other 179 tests pass. CI doesn't run unit tests yet. Fix this before the Phase 2 tests depend on it.
- **Exported audio is Opus inside MP4.** TikTok and iOS may handle AAC more reliably, so check this in Phase 4 and switch the audio codec if needed.
- **The editor shows a "desktop only" screen** on screens narrower than 1024 px (`components/editor/mobile-gate.tsx`). Phase 4 replaces it.
- **`next start` warns** that it doesn't support `output: "standalone"`, but it works. The deploy target is decided in Phase 5.
- **The repo root also depends on `next`**, at a newer version (16.2.4) than the web app (16.1.3). Always run Next through the web app's scripts (`bun run dev`, `bun run build`, `bun run start` in `apps/web`). Running `npx next` from elsewhere picks up the wrong version and crashes.
- **The projects page still has a "Home" breadcrumb**, which now just reloads `/projects`. The Phase 1 "Today" screen is the natural new home.
