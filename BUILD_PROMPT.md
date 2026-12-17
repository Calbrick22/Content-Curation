# Build prompt: "Daily Cut", a faceless daily-journal video app (fork of OpenCut Classic)

> **How to use this file:** open a Claude Code session on this repo, then paste everything from **"PROMPT START"** to **"PROMPT END"**. Appendices A–C are part of the prompt; keep them in. The notes at the end are for you, not the builder.

---

## PROMPT START

<role>
You are the lead engineer on a personal app. You'll work in phases, verify each phase before moving on, and stop to ask me only when a decision is genuinely mine. For everything else, pick the sensible default and note it in `DECISIONS.md`.
</role>

<what_im_building>
I'm running a **faceless TikTok account** that documents my career and hobbies day by day. It holds me accountable: every day I capture short video snapshots on my phone, then talk about my day. The topic changes a lot from day to day (a work milestone, a climbing session, a side project, a bad day).

The daily routine the app must make fast, **on my phone**:

1. Pick today's clips from my camera roll (typically 5–20 clips, 2–60 s each, filmed vertically).
2. Record a voiceover **inside the app** (typically 30–90 s) talking about my day.
3. Tap one button. The app transcribes the voiceover, works out what each clip shows, and **builds a draft edit**: at each moment, the clip on screen matches what I'm saying. My voice is the audio, with burned-in captions in TikTok style.
4. I review the draft in the editor, make small tweaks (swap a clip, nudge a cut, fix a caption), then export a 1080×1920 MP4 and share it straight to TikTok.

"Faceless" means my face shouldn't be the content. I'm the voice, and the clips show what I did.

Success means a finished, postable video in **under 10 minutes of my time per day**, with a draft good enough that I'm tweaking, not rebuilding.
</what_im_building>

<decisions_already_made>
- **Base:** this repo was seeded from a snapshot of `opencut-app/opencut-classic` at commit `cf5e79e` (archived, MIT). Upstream git history isn't included. Upstream is no longer maintained, so we own this code now; don't plan on pulling upstream changes. Keep the MIT `LICENSE` and credit OpenCut in the README.
- **Not** the new `opencut-app/opencut` rewrite. It's a skeleton with no timeline or export yet.
- **Primary device: phone** (iOS Safari and Android Chrome). Desktop must keep working, but mobile is where the daily flow lives.
- **AI understanding via the Claude API**, called from server-side routes only. The API key never reaches the browser. Video files stay on the device. Only downscaled still frames and transcript text go to the API.
- **Changed after Phase 2: on-device first.** The draft is matched on the phone by an open-source image-text model (CLIP, via Transformers.js), with nothing uploaded and nothing charged. The Claude routes stay as an optional, paid alternative that only shows when the server has a key. Calling hosted open-source models for sentences the phone isn't sure about, and face flagging, are future features, to be decided after testing on real clips. See DECISIONS.md, "On-device matching".
- **Auto-draft, then tweak:** the AI produces a full draft timeline that opens in the existing editor. It must never export without me reviewing it.
- **Single user (me).** No multi-tenant accounts. Strip or bypass anything that exists only for the public opencut.app site if it gets in the way.
</decisions_already_made>

<codebase_facts>
I checked these in the upstream code. Confirm them against the code before you rely on them, because the copy may have drifted.

- Monorepo: Bun + Turbo. The web app is **Next.js 16** at `apps/web`. There's a Rust/WASM core in `rust/`, consumed as the npm package `opencut-wasm` (^0.2.10), so you shouldn't need to build the WASM unless you change Rust. `apps/desktop` (GPUI) is out of scope; leave it alone.
- `apps/web/.env.example` expects Postgres, Upstash Redis, better-auth, Marble CMS and Freesound. Find out what the **editor route** (`app/editor/[project_id]`) actually needs to run. Projects and media are stored client-side (`services/storage`: OPFS and IndexedDB adapters), so the editor likely needs none of those services. Make the app boot with the minimum.
- **Editor core:** `EditorCore` singleton (`src/core/index.ts`) with managers (`timeline`, `media`, `project`, `scenes`, `command`, `renderer`, ...). Timeline changes go through undoable **commands**: `AddTrackCommand`, `InsertElementCommand` (explicit or auto placement), `BatchCommand`, plus split, move, trim and update commands in `src/commands/timeline/`. Track types: `video | text | audio | graphic | effect`.
- **Reference pattern to copy:** `src/subtitles/insert.ts` → `insertCaptionChunksAsTextTrack()` builds a text track from cues in one `BatchCommand`. The auto-edit should apply the same way, as a single undoable batch.
- **Transcription:** in-browser Whisper via `@huggingface/transformers` in a Web Worker (`src/services/transcription/`). Models range from tiny to large-v3-turbo, default `whisper-small`, q4. It currently returns **segment-level** timestamps (`return_timestamps: true`), not word-level.
- **Canvas presets** include 1080×1920, but the default is 1920×1080.
- **Export:** `services/renderer/scene-exporter.ts` (mediabunny). MP4 and WebM.
- **There's no microphone recording.** Nothing in the codebase uses `getUserMedia` or `MediaRecorder`. You'll build this.
- The editor UI was designed for desktop.
- Read `AGENTS.md` and `docs/` early and follow the repo's conventions.
</codebase_facts>

<architecture>
Build the AI pipeline as **plain, testable modules with clear seams**. The LLM is two well-defined steps inside a deterministic pipeline, not an agent:

```
clips ──► [1 Clip analysis]  frames → Claude (vision) → ClipCatalog   (cached per clip)
voice ──► [2 Record] ──► [3 Transcribe] Whisper → timed Transcript
ClipCatalog + Transcript ──► [4 Edit planning] Claude → EditPlan (JSON)
EditPlan ──► [5 Validate & repair] (code) ──► [6 Apply] one BatchCommand → editor ──► [7 Export & share]
```

1. **Clip analysis.** In the browser, sample frames from each clip: about 1 every 1.5–2 s, capped at about 12 per clip, plus the first and last frame. Downscale to about 768 px on the long edge and encode as JPEG. Each frame carries its timestamp. Send one clip per request to a server route. Claude returns a structured `ClipDescription` (Appendix A). Cache results by a content hash so a re-run never re-pays for a clip.
2. **Record voiceover.** A mobile-first recorder with a big record button, live level meter, timer, playback and retake. Handle the real browser differences: iOS Safari records `audio/mp4`, Chrome records `audio/webm;codecs=opus`. Feature-detect with `MediaRecorder.isTypeSupported`. Microphone access needs HTTPS and a user gesture. Save the take as a media asset in the project.
3. **Transcribe.** Reuse the existing worker. Switch to **word-level** timestamps if the pipeline supports it, because cuts on word boundaries look much better. Pick a default model that finishes a 90-second voiceover in reasonable time on a mid-range phone. Measure it, don't guess, and write the numbers in `DECISIONS.md`.
4. **Edit planning.** One server-side Claude call. Input: the transcript with timings, the clip catalog and the render constraints. Output: an `EditPlan` (Appendix B) that says which clip span covers which stretch of voiceover, and why.
5. **Validate and repair in code, not by trusting the model.** Check: the plan covers the full voiceover with no gaps or overlaps; every source in/out point lies inside the clip's real duration; every shot meets the minimum duration; and every clip ID exists. Fix small problems deterministically: snap to the nearest word boundary, extend a neighbour into a tiny gap, clamp out-of-range times. For anything bigger, make **one** retry that feeds the validation errors back to Claude, then fall back to a simple deterministic plan (clips in order, evenly spread) so I always get a draft.
6. **Apply.** Create or convert the project to 1080×1920 at 30 fps. Voiceover goes on an audio track. Clips go on a video track, cropped or scaled to **fill** 9:16, with their **source audio muted** by default. Add captions as a text track via the existing subtitle path, restyled for TikTok: large, bold, high-contrast and placed in the safe zone, clear of the bottom UI and right-hand buttons. Add an optional title card ("Day N"). The whole thing is one `BatchCommand`, so one undo removes the draft.
7. **Export and share.** Export a 1080×1920 MP4. On mobile, use the Web Share API (`navigator.share` with files) so I can send it straight to TikTok. Fall back to download.

**Mobile UX:** add a dedicated mobile-first **"Today" flow** (its own route) for steps 1–3 plus the "Build my draft" button, with clear progress for each pipeline stage. Make it installable as a PWA. After the draft is built, open the existing editor. Make the editor **usable** on a phone for the tweaks I listed (swap a shot's clip, nudge a cut, edit caption text, scrub and play), even if it's not elegant. Don't rewrite the editor. Add the smallest mobile adaptations that make those four actions work.

**Accountability features (small, but they're why the app exists):** a list of past days with a day counter and a streak, each entry linking to its project, the final export and its transcript.
</architecture>

<claude_api_requirements>
Load the `claude-api` skill before writing any Claude API code, and follow it over your memory. The API has changed recently. Specifically:

- Use the official `@anthropic-ai/sdk` in Next.js **route handlers or server actions only**. The key comes from `ANTHROPIC_API_KEY` in the server environment.
- Model `claude-opus-5-5` for both steps, in one config constant, so I can try a cheaper model later. Set `output_config.effort` explicitly: start at `low` for clip analysis and `high` for edit planning, then tune against the evals.
- Use structured outputs, `client.messages.parse()` with `zodOutputFormat()` and a Zod schema, not "please reply in JSON". Use the **same Zod schemas** for the API call, the validator and the TypeScript types.
- Check `stop_reason` before reading content (for example `refusal` or `max_tokens`). Enable the server-side refusal fallback as the skill describes.
- Put the stable system prompts first and cache them (prompt caching), with per-request data after them.
- Use no assistant prefill and no `temperature` (both return errors on current models).
- Protect the API routes. This is a public URL holding my key, so put a simple shared-secret passcode in front (stored in an httpOnly cookie after first entry) and a basic per-day request cap.
- Log every call's token usage, and show me an estimated cost per video in a small dev panel.
</claude_api_requirements>

<runtime_prompts>
The two runtime prompts in **Appendix A (Clip Analyst)** and **Appendix B (Edit Director)** are deliberate first drafts. Store each as a versioned file under `apps/web/src/ai/prompts/` (for example `clip-analyst.v1.md`), load it at build time, and record the prompt version in every saved `EditPlan`. Change them when testing shows a reason to, one change at a time, and log what you changed and why in `apps/web/src/ai/prompts/CHANGELOG.md`.
</runtime_prompts>

<phases>
Work in this order. Each phase ends with its check passing and a commit. Ask before starting a phase only if the previous phase left a decision that's mine to make.

**Phase 0: Repo setup.** The code is already in place: the first commit is the opencut-classic snapshot, with the LICENSE kept. Rename the product to "Daily Cut" where users see it. Remove or stub the marketing site, blog, sponsors, auth and feedback pieces the editor doesn't need. Get `bun install` and the web dev server running with the minimum env.
*Check:* the editor loads, imports a clip, and exports an MP4 locally with no Postgres or Redis running.

**Phase 1: Today flow, recorder, transcription.** Build the mobile route, the clip picker (multi-select from the camera roll via `<input type="file" accept="video/*" multiple>`), the recorder and transcription with word timestamps.
*Check:* in Playwright with iPhone and Pixel emulation (and a fake media stream for the microphone), I can pick fixture clips, record and get a timed transcript.

**Phase 2: AI modules.** Build frame sampling, the clip analysis route, the edit planning route, Zod schemas, the validator and repair logic, and the deterministic fallback.
*Check:* unit tests for the validator and repair logic against hand-written good, bad and edge-case plans. Run the eval harness (below) on the fixtures and report the scores.

**Phase 3: Apply to timeline.** Convert an `EditPlan` into one `BatchCommand`: 9:16 project, voiceover, muted clips with fill-crop, TikTok captions and the title card.
*Check:* a fixture plan produces a timeline whose element times match the plan to the frame, and undo removes all of it.

**Phase 4: Mobile editor tweaks, export and share, history and streak.**
*Check:* the full flow end to end in mobile emulation, from picking clips to an exported MP4 that triggers the share sheet. Take screenshots of each screen at phone size and look at them yourself before calling it done.

**Phase 5: Deploy.** Deploy to whichever host is least work given the repo's existing config (it has wrangler and open-next for Cloudflare). Use HTTPS (required for the microphone), set secrets and keep the passcode gate on.
*Check:* a real deploy URL that I can open on my phone.
</phases>

<evals>
The draft is only useful if clip matching is good, so build a small, honest eval harness in Phase 2 before tuning anything:

- `fixtures/days/`: at least 4 synthetic "days" covering different kinds of topic. Each has 6–12 short, royalty-free or self-generated clips (generate simple test clips with ffmpeg if needed, such as coloured scenes with on-screen text like "laptop with code" or "climbing wall", so matching is checkable), a scripted voiceover transcript with timings, and a hand-labelled **expected clip for each sentence** (allowing several acceptable clips).
- Include edge cases: a voiceover longer than the total clip footage; a single clip; clips unrelated to anything said; a topic change mid-voiceover; a one-sentence voiceover; and silence at the start and end.
- Metrics: **coverage validity** (must be 100% after repair), **match accuracy** (the share of sentences whose clip is in the acceptable set; target ≥ 80% before tuning effort or model), **pacing** (share of shots between 1.2 s and 4 s) and **variety** (no clip span reused while unused footage remains).
- `bun run eval` prints a table for each fixture. Every prompt change in the CHANGELOG records the scores before and after.
</evals>

<working_rules>
- The codebase is large. Read the relevant managers and commands before writing code that touches them, and reuse existing utilities (media time, placement, subtitles, storage) rather than writing new ones.
- Keep AI code in `apps/web/src/ai/` (client-side sampling and orchestration) and `apps/web/src/app/api/ai/` (server routes). Keep timeline application in one file that depends only on `EditPlan` and the command API.
- Don't commit secrets, test videos over about 5 MB, or model weights.
- Report faithfully. If a check fails or you skipped something, say so with the output.
- When you finish, give me: what works, what doesn't yet, the eval scores, the measured cost and processing time per video, and the three changes you'd make next.
</working_rules>

---

### Appendix A: Clip Analyst (runtime system prompt, v1)

```text
You describe short personal video clips so that an editor can later match them to a voiceover.

The clips come from one person's daily life: their work (often a laptop or desk, meetings, a commute, an office or a home office) and their hobbies, which vary. The account is faceless: the person narrates and the footage shows what they did. Your description is the only way the editor will "see" the clip, so describe what is visibly there, concretely, in words that someone talking about their day would use.

You receive frames sampled from ONE clip, in order, each labelled with its timestamp in seconds, plus the clip's total duration.

Describe:
- What the clip shows overall, in one plain sentence.
- The activity, setting and notable objects. Include any readable on-screen text (app names, signs, slide titles, code editor, scoreboard) since the narrator may mention them.
- Segments: split the clip into stretches that would look different on screen (a camera move, a new subject, a cut in the source). For each, give start and end times taken from the frame timestamps, a short description and a usability rating.
- Quality flags for each segment: shaky, too dark, blurry, mostly static, and whether a person's face is clearly visible and identifiable. That last flag matters most, because face segments must be avoided.
- Mood or energy (calm, busy, celebratory, frustrated, focused), only when it's visible.
- A few search tags, the words a narrator might say that this clip would illustrate (for example "deploy", "bouldering", "coffee", "late night", "team meeting").

Don't guess at things you can't see, and never identify who a person is. Say "a person" rather than naming them. If frames are ambiguous, say what is visible and mark your confidence as low.
```

Its output schema (write it as Zod in code):

```ts
ClipDescription = {
  clipId: string,
  durationSec: number,
  summary: string,                       // one sentence
  setting: string,
  activity: string,
  visibleText: string[],
  tags: string[],                        // 3–10 lower-case narrator words
  mood: string | null,
  segments: Array<{
    startSec: number, endSec: number,
    description: string,
    usability: "good" | "ok" | "poor",
    flags: { faceVisible: boolean, shaky: boolean, dark: boolean, blurry: boolean, static: boolean },
  }>,
  confidence: "high" | "medium" | "low",
}
```

### Appendix B: Edit Director (runtime system prompt, v1)

```text
You are the editor for a faceless daily-journal TikTok account. The creator recorded a voiceover about their day and filmed clips during it. Your job is to decide what is on screen at every moment of the voiceover, so that what the viewer sees matches what they hear.

You receive:
- The voiceover transcript with word-level timings (seconds) and its total duration.
- A catalog of clips, each with segment-level descriptions, quality flags and tags.
- Render constraints: 9:16, minimum and maximum shot lengths.

How to edit:
1. Cover the voiceover from start to end with consecutive shots: no gaps, no overlaps. Start and end cuts on word or phrase boundaries, never mid-word.
2. Match meaning. Prefer a clip that literally shows what's being said ("pushed the release" → the laptop showing a terminal). If none does, use one that fits the theme or mood of that stretch. Use a neutral establishing shot only when nothing fits, and say so in that shot's reason.
3. Pacing: shots usually last 1.5–3.5 s. Hold longer (up to the maximum) on a moment the narrator dwells on, and cut faster through lists or energetic passages. The first 2 seconds are the hook: open on the most visually interesting relevant shot, not necessarily the first clip filmed.
4. Avoid segments flagged faceVisible. Also avoid segments marked poor, shaky or dark unless nothing else fits, and then use the steadiest part.
5. Variety: don't reuse the same clip span while relevant unused footage remains. If the voiceover outlasts the usable footage, reuse different parts of a clip before repeating the same part.
6. Each shot takes a source window [sourceInSec, sourceOutSec] inside one segment, the same length as the stretch of voiceover it covers. Never ask for footage beyond a clip's duration.
7. Optionally add up to 3 short on-screen text overlays (≤ 5 words) for key moments, such as a number, a milestone or a punchline. Captions are added separately, so don't repeat the transcript.
8. Write a short title for the day (≤ 6 words) drawn from what was actually said.

For each shot, give a one-line reason linking the words to the footage. The creator reads these when tweaking, so make them specific.
```

Its output schema:

```ts
EditPlan = {
  promptVersion: string,
  title: string,
  shots: Array<{
    vStartSec: number, vEndSec: number,      // span of the voiceover
    clipId: string,
    sourceInSec: number, sourceOutSec: number,
    matchType: "literal" | "thematic" | "filler",
    reason: string,
  }>,
  overlays: Array<{ atSec: number, durationSec: number, text: string }>,
}
```

### Appendix C: Draft-quality rubric (for my reviews and for an optional LLM grader later)

Score each draft from 1 to 5 on each line:
1. **Relevance:** at each moment, does the footage match what's being said?
2. **Hook:** do the first 2 seconds make you want to keep watching?
3. **Pacing:** do the cuts feel natural, landing on phrase boundaries and never jarring?
4. **Faceless:** is no identifiable face on screen?
5. **Tweak effort:** how many edits would I make before posting? (5 = none, 1 = rebuild)

## PROMPT END

---

## Notes for you (not part of the prompt)

**Why OpenCut Classic and not the repo you linked.** `opencut-app/opencut` is being rewritten from scratch. Right now it has about 100 files: a desktop shell with empty panels and a web scaffold of UI components, with no timeline, rendering or export. `opencut-app/opencut-classic` is the full editor (timeline, captions, in-browser Whisper, MP4 export, local storage). It's archived, so you'll maintain your copy yourself. That's fine for a personal app, but you won't get upstream fixes.

**Prompt design choices.**
- I gave the builder the decisions you've made and the codebase facts I verified, so it spends its effort building rather than re-exploring or re-asking.
- The AI is two structured calls inside a deterministic pipeline, not an "agent". It's cheaper and more predictable, and the code-side validation, repair and fallback mean you always get a draft even when the model slips.
- I wrote the two runtime prompts (Appendices A and B) myself, since they decide whether the edits are any good. The build prompt tells Claude Code to version them and to change them only against the eval harness.
- The phases have concrete checks, so you can see where things stand if a session runs out.

**Things I couldn't test.** I haven't run the runtime prompts against real clips: there's no API key or test footage here. The ≥ 80% match target is an assumption until Phase 2 produces real numbers. Rough cost: a day with about 15 clips at about 12 frames each is around 180 small images plus one planning call, probably tens of pence a video on Opus 5.5. Phase 2 measures it. If it's too much, the first levers are fewer frames per clip and a cheaper model for clip analysis.

**Known risks.**
- **In-browser Whisper on a phone** may be slow for 90 s of audio; Phase 1 measures this. If it's too slow, the fallback is server-side transcription, which needs a speech-to-text API (Claude doesn't take audio input).
- **Exporting on iOS Safari:** WebCodecs MP4 encoding there is newer and less tested than in Chrome. Check this early in Phase 4.
- **Posting straight to TikTok** via their API requires an app review, so the prompt uses the phone's share sheet instead.
- **The mobile editor** will be functional rather than polished. The prompt deliberately limits it to four tweak actions.
