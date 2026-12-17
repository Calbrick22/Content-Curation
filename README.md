# Daily Cut

A personal app for a faceless daily-journal TikTok account. Each day: pick the clips you filmed, record a voiceover about your day, and get a draft vertical video where the footage matches what you're saying. Tweak it in the editor, export, and post.

`BUILD_PROMPT.md` describes the full plan and its phases. `DECISIONS.md` records the choices made along the way.

## Status

- **Phase 0 (done):** the OpenCut Classic editor runs on its own, with no database, auth, analytics or marketing site.
- **Phases 1–5:** the daily flow, AI draft, mobile tweaks and deployment are still to come.

## Running locally

You need [Bun](https://bun.sh).

```bash
bun install
```

```bash
cd apps/web && bun run dev
```

Then open http://localhost:3000. No `.env` file is needed. Optional settings are listed in `apps/web/.env.example`.

## Credits

Daily Cut is built on [OpenCut Classic](https://github.com/opencut-app/opencut-classic) by the OpenCut team, starting from commit `cf5e79e`, under the MIT licence (see `LICENSE`). OpenCut's maintained rewrite lives at [opencut-app/opencut](https://github.com/opencut-app/opencut).
