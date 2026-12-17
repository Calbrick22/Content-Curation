# Daily Cut

A personal app for a faceless daily-journal TikTok account. Each day: pick the clips you filmed, record a voiceover about your day, and get a draft vertical video where the footage matches what you're saying. Tweak it in the editor, export, and post.

`BUILD_PROMPT.md` describes the full plan and its phases. `DECISIONS.md` records the choices made along the way.

## Status

- **Phase 0 (done):** the OpenCut Classic editor runs on its own, with no database, auth, analytics or marketing site.
- **Phase 1 (done):** the Today screen (`/today`): add the day's clips, record a voiceover in the app, and get a word-timed transcript on the device.
- **Phase 2 (done):** the AI modules. "Build my draft" on the Today screen describes each clip from a few still frames and plans which clip covers each part of the voiceover, using Claude through server routes behind a passcode. Plans are checked and repaired in code, with a simple draft made in code when the AI isn't available. The draft is listed on the Today screen; putting it on the timeline is Phase 3.
- **Phases 3–5:** applying the draft to the timeline, mobile tweaks and deployment are still to come.

## Running locally

You need [Bun](https://bun.sh).

```bash
bun install
```

```bash
cd apps/web && bun run dev
```

Then open http://localhost:3000, which goes to the Today screen. No `.env` file is needed. Optional settings are listed in `apps/web/.env.example`.

### AI draft

The AI draft needs two settings in `apps/web/.env.local` (never committed):

- `DAILY_CUT_PASSCODE`: a passcode of 8+ characters. Each device asks for it once.
- `ANTHROPIC_API_KEY`: a Claude API key. For local development you can instead run `ant auth login` (Anthropic's CLI) and leave the key unset.

Without them, "Build my draft" offers a simple draft instead (clips in order).

### Tests and evals

```bash
cd apps/web && bun run test
```

```bash
cd apps/web && bun run fixtures && bun run eval
```

`bun run eval` scores a planner on the synthetic days in `fixtures/days/`. With no options it scores the simple planner, which costs nothing. `bun run eval -- --planner claude --catalog claude --confirm` runs the full AI pipeline; it calls the Claude API and prints a cost estimate first. See `apps/web/scripts/eval/run-eval.ts` for the options.

## Credits

Daily Cut is built on [OpenCut Classic](https://github.com/opencut-app/opencut-classic) by the OpenCut team, starting from commit `cf5e79e`, under the MIT licence (see `LICENSE`). OpenCut's maintained rewrite lives at [opencut-app/opencut](https://github.com/opencut-app/opencut).
