# Decisions

Choices made while building Daily Cut, with the reason for each. Newest phase at the top.

## Phase 1: Today flow, recorder, transcription

### How a day is stored
- **Each day is an ordinary editor project** named like "Day 3 · Thu 17 Dec", set to 1080×1920. The clips and the voiceover are imported straight into it, so nothing is stored twice and "Open in editor" shows today's material.
- **A small day record** (`src/daily/`, IndexedDB database `daily-cut-days`) holds what the editor doesn't track: the date, day number, which asset is the voiceover, and the transcript. The clips are simply the project's video and image assets, so removing a clip in the editor removes it from Today too. Records whose project has been deleted are cleaned up automatically.
- **Day number = how many days have been recorded**, including today, not days since the first one, so a skipped day doesn't jump the count. It's set when the day is created; changing the rule later means changing `findToday()` in `day-session.ts`.
- **A day starts when you first add a clip or record.** Opening the app doesn't create an empty project.

### Screens
- `/` now opens `/today` (and the installed app starts there). The projects list is linked from the top of the page.
- The Today screen has three steps (clips, voiceover, transcript) and one action pinned to the bottom, "Open in editor". The automatic "Build my draft" action arrives in Phase 3.
- On a phone, the editor still shows the "Desktop only" screen until Phase 4. Its link now goes back to Today instead of OpenCut's deleted roadmap page.

### Recording
- `MediaRecorder` with echo cancellation, noise suppression and auto gain. Chrome and Firefox record Opus in WebM; Safari records AAC in MP4. Each browser only has to decode its own recordings.
- The voiceover's duration is measured by decoding the audio. MediaRecorder's WebM files often report an unknown duration, which would break the timeline.
- Recording stops by itself at 3 minutes. The screen is kept awake while recording where the browser allows it.
- While recording, the bottom bar is hidden and the stop button scrolls into view. In testing, the bar covered the stop button.
- "Record again" replaces the old take (it can still be undone in the editor). The old transcript is hidden as soon as the new take starts.
- Microphone errors (blocked permission, no microphone, mic in use by another app, no https) each get a plain-English message.

### Transcription
- **Word-level timestamps** use the "timestamped" Whisper exports (`onnx-community/whisper-*_timestamped`), which return a start and end time for every word. The captions feature in the editor still uses the original models and is unchanged.
- **Model: Whisper base** (q4), language fixed to English (`src/daily/config.ts`). Measured on the 35-second sample voiceover:

  | Where | Model | Model ready | Transcribe | Notes |
  |---|---|---|---|---|
  | Node, server CPU | base | 3.6 s | 2.7 s | accurate timings; spelled "boldering" |
  | Node, server CPU | small | 5.8 s | 6.3 s | correct spelling; first word's start wrong (0 s) |
  | Headless Chromium (WASM), server CPU | base | 3.8–4.9 s | 15.9–17.2 s | first run includes model download |

  These aren't phone measurements. Chromium's CPU throttling doesn't slow the transcription worker, so it can't simulate a phone. To get real numbers, the transcript shows "model ready in X s, transcribed in Y s", saved with each day. If a 90-second voiceover takes too long on your phone, the options are the tiny model (faster, less accurate) or server-side transcription (needs a speech-to-text API).
- **Word timing clean-up** (`src/transcription/words.ts`, unit tested): Whisper sometimes stretches a word back over the silence before it. Any word longer than 1.2 s is pulled forward to 0.6 s, and words never overlap. Words are grouped into phrases at sentence ends, pauses of 0.8 s or more, or 22 words.
- `decodeAudioToFloat32` now closes its AudioContext. Upstream leaked one per call, and iOS Safari allows only a few.

### Verification
- `scripts/check-today.cjs` runs the whole flow on an emulated iPhone 15 and Pixel 7 in Chromium, with a fake microphone playing a generated voiceover. On each phone it adds 3 clips, records about 37 s, waits for the transcript and checks it has the expected words (84 words with timings). It checks the level meter reacts (median 0.6) and the stop button stays visible. It reloads and checks the clips, voiceover and transcript are still there, then opens the editor. On the Pixel it also checks "Record again" replaces the transcript. Both pass with no browser errors.
- Test inputs: the voiceover was synthesised with Piper (`en_GB-alan-medium` voice) from a short script about a day, padded with 1 s of silence at each end, as 48 kHz mono WAV. The clips are 3-second ffmpeg colour cards labelled "dashboard on laptop", "coffee by the canal" and "climbing wall purple".
- In the desktop editor, a day opens as a 9:16 project named "Day 1 · Thu 17 Dec", with its three clips and the voiceover at the correct length.
- The Phase 0 export test still passes.

### Not yet tested
- **A real phone and real Safari.** The checks use Chromium with phone screen size, touch and user agent. iOS Safari's recording (AAC in MP4) and its microphone permission prompts are only tested by code review. Try it on your iPhone once Phase 5 deploys over https.
- **A long voiceover.** The test voiceover is 35 s; the target is up to 90 s.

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
- **The projects page still has a "Home" breadcrumb.** Fixed in Phase 1: Home now opens the Today screen.
