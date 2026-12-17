# Daily Cut

A personal app for a faceless daily-journal TikTok account. Each day: pick the clips you filmed, record a voiceover about your day, and get a draft vertical video where the footage matches what you're saying. Tweak it in the editor, export, and post.

`BUILD_PROMPT.md` describes the full plan and its phases. `DECISIONS.md` records the choices made along the way.

## Status

- **Phase 0 (done):** the OpenCut Classic editor runs on its own, with no database, auth, analytics or marketing site.
- **Phase 1 (done):** the Today screen (`/today`): add the day's clips, record a voiceover in the app, and get a word-timed transcript on the device.
- **Phase 2 (done):** the AI modules. "Build my draft" on the Today screen describes each clip from a few still frames and plans which clip covers each part of the voiceover, using Claude through server routes behind a passcode. Plans are checked and repaired in code, with a simple draft made in code when the AI isn't available. The draft is listed on the Today screen; putting it on the timeline is Phase 3.
- **On-device matching (done):** "Build my draft" now runs on the phone by default. An open-source image-text model (CLIP) scores how well each clip fits each sentence, and the planner picks clips from those scores. Nothing is uploaded or charged; the model downloads once (153 MB). The Claude path is still there as a paid option when the server has a key.
- **Phase 3 (done):** the draft goes straight onto the timeline as one undoable step: 1080×1920 at 30 fps, the voiceover, the clips muted and cropped to fill, word-timed captions and a "Day N" title card.
- **Phase 4 (done):** on a phone, "Review and export" opens a simple editor: watch and scrub, swap a shot's clip, move a cut, fix a caption, undo. Export makes an MP4 (H.264 and AAC) on the phone and opens the share sheet. History (`/days`) lists every day with its transcript and video, and the Today screen shows your streak.
- **Smoother drafts (done):** where no clip clearly fits what you say, the draft flows instead of hunting for matches: longer shots, each clip played on in the order filmed, cuts on pauses, short crossfades and a slow zoom on every shot. Each cut's fade can be switched on or off in the phone editor.
- **Phase 5 (in progress):** hosting on Vercel, so the app has an HTTPS address and the microphone works on a phone. See "Putting it online" below.

## Running locally

You need [Bun](https://bun.sh).

```bash
bun install
```

```bash
cd apps/web && bun run dev
```

Then open http://localhost:3000, which goes to the Today screen. No `.env` file is needed. Optional settings are listed in `apps/web/.env.example`.

### Draft

"Build my draft" works with no settings: it matches clips to your words on the device. The first build downloads the matching model from Hugging Face (153 MB, cached by the browser after that).

To also offer Claude as a paid alternative, set two things in `apps/web/.env.local` (never committed):

- `DAILY_CUT_PASSCODE`: a passcode of 8+ characters. Each device asks for it once.
- `ANTHROPIC_API_KEY`: a Claude API key. For local development you can instead run `ant auth login` (Anthropic's CLI) and leave the key unset.

With them set, the Draft step shows "Use Claude instead (paid)".

### Putting it online (Vercel)

The microphone only works over HTTPS, so test on a phone through a hosted copy. Vercel's free Hobby plan is enough: the server only serves pages, and all the work (transcribing, matching, export) happens on the phone.

1. Sign in at [vercel.com](https://vercel.com) with GitHub, then choose **Add New… → Project** and import this repository.
2. Set **Root Directory** to `apps/web`. Leave everything else as it is: `apps/web/vercel.json` sets the framework (Next.js), `bun install` and `bun run build`.
3. Choose **Deploy**. Vercel builds the production branch (`main`) and gives you an address like `https://<project>.vercel.app`. Every push to `main` deploys again; pushes to other branches get their own preview address.

No environment variables are needed. The Claude option stays off unless you add `DAILY_CUT_PASSCODE` and `ANTHROPIC_API_KEY` under **Settings → Environment Variables**.

The repo also still has the Cloudflare set-up (`bun run deploy` in `apps/web`), but the app is 3.5 MB compressed, over the 3 MB limit of Cloudflare's free Workers plan.

### Tests and evals

```bash
cd apps/web && bun run test
```

Browser checks on emulated phones (start the app first; they print a JSON summary and save screenshots). `check-end-to-end.cjs` covers the whole day from clips to a shared MP4; it needs a WAV voiceover and some clips:

```bash
DEVICE="iPhone 15" VOICE_SECONDS=33 node scripts/check-end-to-end.cjs http://localhost:3000 voice.wav out/ clip1.mp4 clip2.mp4
```

```bash
cd apps/web && bun run fixtures && bun run eval
```

`bun run eval` scores a planner on the synthetic days in `fixtures/days/`. With no options it scores the simple planner, which costs nothing.

The on-device planner is scored on real photos (from Wikimedia Commons and Open Images, listed with licences in `fixtures/days/photos.json`), which are downloaded rather than committed:

```bash
cd apps/web && bun run fixtures -- --footage photos && bun run eval -- --planner local
```

`--model siglip-b16` tries the other model; `--set reusePenalty=0.4` tries a planner setting. `bun run eval -- --planner claude --catalog claude --confirm` runs the full AI pipeline; it calls the Claude API and prints a cost estimate first. See `apps/web/scripts/eval/run-eval.ts` for the options.

## Credits

Daily Cut is built on [OpenCut Classic](https://github.com/opencut-app/opencut-classic) by the OpenCut team, starting from commit `cf5e79e`, under the MIT licence (see `LICENSE`). OpenCut's maintained rewrite lives at [opencut-app/opencut](https://github.com/opencut-app/opencut).

Exports use [Mediabunny](https://mediabunny.dev); where the browser can't encode AAC audio, its [AAC encoder extension](https://www.npmjs.com/package/@mediabunny/aac-encoder) (MPL-2.0, built from FFmpeg's encoder) is loaded. On-device matching uses [CLIP](https://huggingface.co/Xenova/clip-vit-base-patch32) (MIT) through [Transformers.js](https://huggingface.co/docs/transformers.js).
