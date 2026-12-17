# Decisions

Choices made while building Daily Cut, with the reason for each. Newest phase at the top.

## Auto-edit v2, step 2: day export for tuning, and a whole-video eval

So the auto-edit can be tuned on real days, not just the made-up ones.

- **Tuning file from the phone.** In the phone editor: Export, then "Help tune the auto-edit". You rate the draft from 1 to 5, add a note, and get a `.json.gz` to share or save. It holds:
  - the transcript
  - small frames (about 2 a second, 256 px)
  - the per-frame analysis numbers, so moments can be redone with new settings
  - the matching model's frame and sentence vectors from the phone
  - the draft, and the cut as you left it, including whether you changed it

  It doesn't hold the videos or your voice. 45 s of footage came to 0.5 MB, made in about 2 s on desktop Chromium. The format is in `apps/web/src/daily/tuning-format.ts`.
- **The file goes nowhere by itself.** It goes to the share sheet or downloads; nothing is uploaded.
- **Real days stay out of git.** This repository is public, and a tuning file shows what you filmed and said. So `fixtures/real-days/` is ignored apart from its README.
- **The phone's own vectors make replays exact.** With them, the eval's replay of a day matches the phone's draft exactly. Before, vectors remade in Node differed slightly from the browser's and flipped 2 of 12 near-tie shots.
- **Whole-video eval** (`apps/web/scripts/eval/video-metrics.ts`). It scores a cut by:
  - quality of the footage on screen
  - seconds of poor or shaky footage
  - stutters: replays within 10 s, and jump cuts
  - scene changes inside shots
  - shot lengths
  - brightness change at cuts

  It needs no labels, so `bun run eval -- --planner local --real` works on real days. It also runs on the made-up days, from ffmpeg frames.
- **Baseline, v1 planner on the made-up days:** footage quality 0.72 and 25 stutters. Day 3 has footage worth 0.3x the voiceover, so its replays can't be avoided. Days 1 and 2 have enough footage and still stutter 4 times each: that's what the v2 planner has to fix.
- **Fix: the clip hash ignores the file's type now.** Clips read back from the browser's storage come without a MIME type, so after a reload a clip hashed differently. Its cached vectors (and Claude descriptions) were then missed, and rebuilding a draft re-read every clip. Existing caches miss once after this change.
- **Checked:**
  - `scripts/check-tuning-export.cjs` on an emulated Pixel 7 (iPhone 15 earlier in the work): 9 clips from the climbing day, the shaky and two-scene test clips, and a photo. It moves one cut, rates 4 with a note, and checks the file. Every clip had frames, previews, moments and vectors. The two-scene clip split at 3.0 s. The moved cut was recorded.
  - Replaying that file in the eval matched the phone's draft exactly.
  - 152 unit tests pass.

## Auto-edit v2, step 1: footage analysis

Asked for after the freeze report: rethink how the draft picks clips and orders them, not just patch the cuts. The plan is in `docs/auto-edit-v2.md`. In short: understand each clip first (what parts are steady, shaky, dark, blurry, where it changes scene), split the voiceover into beats, then plan the whole video at once instead of sentence by sentence. Each step is switched off until it beats the current planner in the eval.

- **Done so far: footage analysis** (`apps/web/src/ai/footage/`). Each clip is decoded at 4 frames a second, 72×128 grey, and every frame gets brightness, contrast and sharpness. Each pair of frames gets how far the picture moved and how much changed that movement can't explain. A big unexplained change is a scene cut. Each clip becomes a list of moments, each marked still, moving or shaky, with a quality score from 0 to 1.
- It runs on the phone with no model and nothing sent anywhere: about 0.2 s for a 4 s clip in desktop Chromium.
- **Checked** in the browser with `scripts/check-footage-analysis.cjs` on six made-up clips: steady, pan, shake, blur, dark, and a cut from one scene to another at 3 s. Each was told apart (quality 1, 1, 0.4, 0.62, 0.05; the scene cut found at 3.0 s). The sharpness scale was set from those decoded clips (`sharpEnough` 0.004 → 0.03); 9 unit tests cover the maths on synthetic frames.
- **Not yet used by the draft.** The numbers are tuned on made-up clips, and phone footage will move them. A plain wall or sky looks "soft" to the sharpness measure. Next: a day export, so real days can tune these numbers and a whole-video eval can score drafts.

## Fix: frozen frames at transitions

Reported from the phone: some transitions stuck on a still of the outgoing clip. Two causes, both confirmed in code; the fixes are checked in the browser but not yet on your footage.

- **One clip in two places at once.** A cut from a clip to a later part of the same clip got a crossfade, so two pieces of that clip overlapped. The player keeps one decoder per clip (`VideoCache`, keyed by media), so the two requests cancel each other and one gets the last decoded frame. Now a crossfade is never built between two parts of one clip. The draft doesn't ask for one, and the phone editor's fade switch says why. A decoder per shot would also fix it, but on a phone that means one decoder for every shot.
- **Clip length included the sound.** On import, a video's length was the file's longest track. Phone clips often carry sound a little past the last frame, and footage planned in that gap played as a still. Import now uses the video track's own length; a test clip with 5 s of picture and 5.6 s of sound now reads as 5 s, where it used to read 5.6. Clips already imported keep their old length, so plans and fades also leave the last 0.25 s of every clip alone (`CLIP_END_MARGIN_SEC`, `TRANSITIONS.endMarginSec`), and moving a cut in the phone editor stops there too.
- Checked: 134 unit tests, and `check-end-to-end.cjs` on Pixel 7 with two such clips. It now also asserts that no clip is on screen twice at once and reports each clip's length.

## Smoother drafts when nothing clearly matches

Asked for, after the first test on a phone: with few clips the draft cut back and forth between the same clips every couple of seconds and the cuts felt clunky. Where no clip clearly fits what's being said, the edit should favour smooth flow over matching.

### Planner (`apps/web/src/ai/local/local-planner.ts`)
- **Unsure stretches are planned for flow, not meaning.** Neighbouring sentences with no clear match are planned as one stretch. The planner picks the clip first, then ends the shot on the best pause its footage can reach. It prefers unseen footage, plays each clip on from where it stopped (in the order filmed), never puts a clip straight after itself, and avoids A-B-A. Shots aim for 4 s (2.5 to 5.5 s) instead of 2.5 s. The weak match scores still count, but only a little (`LOCAL_PLANNER.flow`).
- **Clips that clearly fit a later sentence are kept for it.** A flowing stretch avoids them, so a matching shot later still has fresh footage.
- **Cuts land on pauses.** Each cut goes to the gap near its ideal time with the longest pause (a comma counts as a short one), rather than simply the nearest gap.
- **No stutters or jump cuts.** A clip that follows itself carries on from where it stopped, and the two shots become one (up to 6 s). If it can't carry on, it skips ahead 1.5 s so the cut reads as time passing. Replaying footage that was just on screen is never chosen.
- **Eval (photos, CLIP B/32), before → after:** variety (no footage reused while unseen footage was left) 63% → 90%; match accuracy 52% → 48%; mean shot 2.2–2.5 s → 2.2–3.8 s. All the match losses are sentences where no clip clearly fit, where the eval's "acceptable" clip had been picked by a weak score, plus one where a strong match would have replayed footage just shown. The pacing metric (1.2–4 s) now flags the longer flowing shots on purpose (88%).

### Timeline (`apps/web/src/ai/transitions.ts`)
- **Crossfades (0.35 s)** at every cut next to a flowing shot, and where a clip cuts to itself. Cuts between two clear matches stay hard, because a hard cut on a new sentence reads as deliberate.
- A crossfade needs two pictures at once, so it is a short copy of a clip on a "Transitions" track just above the clips, under the captions and title. The incoming shot starts early and fades in; if its clip has no earlier footage, the outgoing shot runs on and fades out instead. The main track stays back to back, so moving a cut works as before.
- **A slow zoom on every shot** (5%, alternating in and out). Held and repeated footage feels less static, and the fade copies hold the zoom value at their edge, so nothing jumps.
- **Tweaks keep them in step:** after a swap or a moved cut, zooms are re-fitted and the same cuts' fades are rebuilt from the new shots. In the phone editor's shot tools, each cut has a "Fades in / Hard cut" switch, which says why when the clips have no footage to spare for a fade.
- In the full desktop editor the fades are ordinary clips on the Transitions track. Editing the main track there doesn't move them; deleting the track removes them.

### Today screen
- The "No clear match … Check these first" warning is gone. One line says how many sentences have a clip that fits and that the rest flow with soft fades.
- A tip appears when there's less footage than 1.2× the voiceover ("about 18 s of footage for a 33 s voiceover, so some of it plays twice").
- The shot list is folded away ("See the N shots"), with flowing shots grouped into one row.

### Checked
- 130 unit tests pass, including the first test's shape: a long, vague sentence and five clips, one long. They check no clip comes straight back, no A-B-A, longer shots, every clip used before footage repeats, and cuts between words. Other new tests cover fades (timing, footage, opacity 0→1 through the renderer's own resolver), zoom, tweaks and the summary. The build passes.
- `check-end-to-end.cjs` on iPhone 15 with 4 clips (18 s) for a 33 s voiceover: 13 shots, 5 crossfades, a zoom on all 13, the Transitions track under the text, and no shot replaying footage just shown. In the exported MP4 the middle frame of a fade sits between the two shots (20.5 from their average against 78 between them). The export took 188 s on the server.
- Not yet seen on a real phone. With only 4 short clips some footage still repeats in the matched parts; that's the footage limit the tip points out.

## Phase 5: hosting on Vercel

Asked for: host the app on Vercel so it can be tested on a phone (the microphone needs HTTPS).

- **Vercel over Cloudflare.** The repo came with an OpenNext set-up for Cloudflare Workers. It builds, but `wrangler deploy --dry-run` puts the worker at 3.5 MB compressed, over the free plan's 3 MB limit, so it would need the $5/month plan. On Vercel the Hobby plan is enough: the server only renders pages and the unused AI routes, and the heavy work happens in the browser.
- **Connected to GitHub, not deployed from the CLI.** Importing the repo in Vercel's dashboard means every push deploys itself, so fixes found while testing go live without anyone holding a Vercel token. It needs one setting by hand, Root Directory `apps/web`; `apps/web/vercel.json` pins the rest.
- **Checked before handing over:** `vercel build` with those settings completes, and the output is about 69 MB of static files (the largest, ONNX Runtime's WebAssembly, is 21.6 MB) and server functions well under Vercel's limits.
- Page metadata falls back to Vercel's production address (`NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL`) when `NEXT_PUBLIC_SITE_URL` isn't set.
- No secrets are set. Without `ANTHROPIC_API_KEY` and `DAILY_CUT_PASSCODE` the AI routes answer 503, so a public URL can't run up a Claude bill.

## Phases 3 and 4: timeline, phone editor, export, history

Asked for: get the app to a functional state end to end, so it can be tested on a phone as a whole.

### Laying the draft on the timeline (Phase 3)
- `apps/web/src/ai/apply-plan.ts` builds the whole timeline from the plan and applies it as **one undoable step**: a batch of the existing `UpdateProjectSettingsCommand` (1080×1920, 30 fps) and a small `ReplaceSceneTracksCommand` that swaps the scene's tracks and puts the old ones back on undo.
- Why not one `InsertElementCommand` per element, like the captions importer: inserting the first clip resizes the canvas to that clip and sets the project's frame rate from it, and auto-placement can nudge elements that touch. Building the tracks directly avoids both and is easy to test.
- Cut times are snapped to frames **once**, and each cut is shared by the shots either side, so shots never gap or overlap. Tests check every cut is within half a frame of the plan (worst seen in the browser: 16.7 ms).
- Clips are muted per clip (so one can be turned back on) and scaled to fill 9:16. The renderer fits sources inside the canvas, so the fill scale is cover ÷ contain.
- Captions come from the word timings: up to 3 words or 16 characters, broken at sentence ends, commas and pauses of 0.35 s or more, and held across short pauses so they don't flicker. They're bold white on a translucent dark box, 30% up from the bottom and with a wider right margin, which keeps them clear of TikTok's caption area and buttons. Text stroke isn't supported by the editor's text elements, so the box gives contrast instead.
- A "Day N" title card shows for the first 2.5 s. Claude drafts add their title under it; on-device drafts don't write a title, so it's just "Day N".
- The draft goes on the timeline as soon as it's built. Rebuilding asks before replacing only if the timeline was changed since (a fingerprint of the tracks is saved when the draft is laid out). Timestamps didn't work for this, because autosave touches them.
- Tests: Bun couldn't load the editor's WASM core, which is why two upstream test files always failed. `scripts/bun-text-loader.ts` now instantiates it for tests. One upstream test built a time from 2.5 ticks (times must be whole ticks); it now uses whole numbers with the same overlap.

### Phone editor (Phase 4)
- The editor route used to show "Desktop only" on phones. Under 1024 px wide it now shows a **phone editor** (`daily/components/mobile-editor.tsx`) built on the same editor core and preview. It does the four tweaks from the brief and nothing else:
  - **Scrub and play:** a large play button and a full-width scrubber under the preview.
  - **Swap a shot's clip:** tap a shot, then "Swap clip" and pick from the day's clips. The shot keeps its place and length; the new clip plays from the same point if it's long enough, else from as late as it can. A clip shorter than the shot is refused with a message.
  - **Nudge a cut:** "Cut before" and "Cut after", 0.1 s (3 frames) per tap. The shot on the left plays on into its footage and the one on the right starts later into its own. It stops at the edge of the footage and won't make a shot shorter than 0.5 s.
  - **Edit caption text:** the Captions tab lists every caption and the title card; editing re-wraps and re-centres it. Emptying a caption removes it.
- Every tweak is one undo step, with undo and redo buttons in the header. "Full editor" switches to the desktop layout for the rest of the visit.
- The tweaks are pure functions (`daily/tweaks.ts`) with unit tests; the screen only applies their result.

### Export and share (Phase 4)
- "Export" renders a 1080×1920, 30 fps MP4 on the device using the existing exporter, at "high" quality (about 6 Mbit/s; a 33 s video was 25 MB).
- **Audio is AAC.** The exporter fell back to Opus when the browser couldn't encode AAC. Opus-in-MP4 doesn't reliably play in iPhone Photos or upload to TikTok. Some browsers lack an AAC encoder (Linux Chromium; Safari support varies), so it now loads Mediabunny's official AAC encoder extension (`@mediabunny/aac-encoder`, MPL-2.0, a WASM build of FFmpeg's encoder) only when the browser has none. Opus is still the last resort.
- The finished video is kept on the device (IndexedDB, latest export per day) so History can share it again without re-rendering.
- "Share to TikTok…" calls the Web Share API with the file, which opens the phone's share sheet; where file sharing isn't supported it downloads instead. Sharing needs a tap, so it's a separate button after the export finishes rather than automatic.

### History and streak (Phase 4)
- `/days` lists every day, newest first: day number, date, status (clips only, voiceover recorded, draft ready, video made), the transcript, a link to its project, and its video.
- A day counts towards the streak once its voiceover is recorded (or it has a video). Today not done yet doesn't break the streak until midnight. The Today screen shows the current streak and links to History.
- The PWA manifest already existed; it now has a 512 px icon, which Android needs to offer "Install app".

### Verification
- Unit tests: 109 pass, 0 fail (`bun test src/ai src/app/api scripts src/timeline src/fps src/daily src/animation`).
- `scripts/check-draft-timeline.cjs` (emulated iPhone 15): the laid-out timeline matched the saved plan to within half a frame for all 13 shots; one undo removed the whole draft (0 elements left) and redo restored it; a rebuild asked first only after a tweak; the timeline came back intact when reopened in the editor.
- `scripts/check-end-to-end.cjs`, run on emulated **iPhone 15** and **Pixel 7** with the day-01 photo clips and a 33 s spoken voiceover:
  - Swapped a clip, moved a cut, undid both and redid, edited a caption, scrubbed and played.
  - Exported and checked the file with ffprobe: H.264 1080×1920 30 fps, AAC 44.1 kHz, 33.2 s, 25 MB.
  - The share sheet was given the MP4. Navigator.share is stubbed in this check, because headless Chromium has no share sheet.
  - History showed "Video made", and the streak was 1 day. No console errors.
  - I looked at screenshots of every screen and at frames from the exported video.
- Timings on the server's CPU (headless, software encoding): transcription 20 s, draft 10–11 s, **export 3 minutes** for 33 s of video. A phone encodes H.264 in hardware, so export should be faster there, but that is **not measured**.

### Not tested yet
- A real phone. In particular: export speed and memory on iOS Safari, whether iOS Safari's WebCodecs handles the export at all, and the real share sheet handing the file to TikTok.
- The app isn't deployed; the microphone needs HTTPS, so a phone can't use it until it is (Phase 5).

## On-device matching (after Phase 2)

Asked for: a draft that runs on the phone for the most part, to see how capable it is before deciding on any external calls. External calls to hosted open-source models, and face flagging, are left for later.

### What runs where
- **"Build my draft" is now on-device by default.** Each clip's frames (the same ones Phase 2 samples) and each sentence of the transcript are turned into vectors by an image-text embedding model, in a web worker. How well a clip fits a sentence is the best similarity over its frames. No frame, clip or transcript leaves the phone; the only network traffic is the one-off model download from Hugging Face.
- **The planner** (`src/ai/local/local-planner.ts`) cuts the voiceover into one stretch per sentence (split in the pause between sentences), cuts long stretches into 1.5–3.5 s shots on gaps between words, and gives each shot the clip that fits best, taking footage around the frame that fits best. Unseen footage is preferred: a clip whose unseen footage has run out loses 0.25 of its score. The plan then goes through the same repair step as a Claude plan, and falls back to clips in order if it can't be repaired.
- **Unsure sentences** (no clip has at least 35% of the match, or the top two are within 10 points) borrow from the sentences either side, and the draft card lists them under "No clear match… Check these first". That list is also where external help would go later.
- Clip embeddings are cached on the phone (IndexedDB `daily-cut-on-device`) by file content and model, so a rebuild only embeds new clips. The model itself is cached by the browser.
- **Claude is still there**, as "Use Claude instead (paid)", shown only when the server has a key. Nothing in the Phase 2 routes changed.

### Model
- **CLIP ViT-B/32** (`Xenova/clip-vit-base-patch32`, MIT licence), 8-bit weights: 153 MB download (89 MB image half, 64 MB text half).
- Tried: **SigLIP base** (`Xenova/siglip-base-patch16-224`, Apache 2.0, 205 MB). It scored 60% against CLIP's 52–55%, which is 2–3 sentences out of 42 and within the run-to-run noise of setting changes. It is 2x slower per frame and 50 MB bigger, so CLIP is the default. Switching is one line (`LOCAL_MATCH_MODEL` in `src/ai/config.ts`).
- Ruled out: **MobileCLIP** (smallest, 55 MB) because Apple's model licence is research-only, which wouldn't suit an account that might earn money. **SigLIP 2** because its text half alone is 283 MB.
- WebGPU is used where the browser has it, WASM otherwise.

### Test footage
- The Phase 2 fixture clips are cards with the scene's label written on them. Image-text models read text, so they flatter this approach: CLIP scores 71% on cards.
- So each fixture scene now also has a real photo (`fixtures/days/photos.json`): 34 from Wikimedia Commons and 4 from Open Images, all Creative Commons or public domain, picked by eye to match the scene. `bun run fixtures -- --footage photos` downloads them (not committed) and turns each into a slow pan, 540×960. A few are stand-ins where no matching photo was found: a generic monitor for "tests passing", a person on a climbing wall for "hangboard", driving from inside a car for "L plates".
- These are still not your footage: they're tidy, well-lit photos, mostly not first-person, and screens (code, test output, emails) are generic monitors. Real clips could score better (clear subjects) or worse (shaky, dark, close-ups).

### Scores (real photos, 6 days, 42 sentences)

| Planner | Validity | Right clip | Pacing | Variety |
|---|---|---|---|---|
| Simple (clips in order) | 100% | 31% | 100% | 96% |
| **On-device, CLIP B/32 (default)** | 100% | **52%** | 100% | 63% |
| On-device, SigLIP base | 100% | 60% | 100% | 60% |
| On-device, CLIP, on label cards (flattered) | 100% | 71% | 100% | 68% |
| Hand-picked check (labels) | 100% | 100% | 75% | 61% |

- Target was 80%. On-device matching roughly closes half the gap between the simple draft and perfect.
- **Where it fails:** abstract sentences ("today was rough", "everyone loved the revenue chart"), screens that all look alike (writing code vs failing tests vs passing tests), and colour words pulling the wrong way ("the deploy went green" picked the climbing wall, which is covered in green holds). It does well on concrete things you can see: coffee, pasta, a climbing wall, a train window, a desk.
- **Settings tried** (none kept that didn't help): borrowing from neighbouring sentences for every sentence (−2 sentences on both models, so now only for unsure ones); also scoring clip-to-sentence (dual softmax, −2 to −4); prefixing sentences with "a photo of" (no change); a reuse penalty of 0.1 or 0.5 (trades right clips for variety). With only 42 sentences, differences of 1–3 are noise, so settings weren't tuned further.
- Variety is lower than the simple draft's because the planner reuses a clip that fits well rather than show one that doesn't.

### Speed (measured on the server, not a phone)
- Bun on server CPU: model load 0.5–1.6 s, 19 ms per frame (CLIP), 2–4 ms per sentence.
- Headless Chromium as an iPhone 15 (WASM, server CPU, fast network): first draft for 8 clips in 9.9 s including the model download; a rebuild in 0.3 s (cached).
- A real phone will be slower; expect seconds per clip on WASM. Not measured on a phone yet.

### Not done
- External calls for unsure sentences (hosted open models or a home Ollama server): left for later, as asked. The unsure list is the hook.
- Face flagging: later, as asked. On-device drafts treat every clip as usable.
- On-device drafts have no written title or text overlays (Claude wrote those). They do get captions and a "Day N" title card, added when the draft is laid out (Phase 3).

## Phase 2: AI modules

### Shape
- **Two server routes do the AI work**: `POST /api/ai/analyze-clip` (one clip's frames in, a ClipDescription out) and `POST /api/ai/plan-edit` (the transcript and catalog in, an EditPlan out). `/api/ai/session` handles the passcode. The browser never talks to Anthropic and never sees the key.
- **The phone does the heavy lifting it can**: frames are sampled in the browser (`src/ai/frames.ts`, mediabunny with a `<video>` seek fallback), one every 1.75 s up to 12 per clip, scaled to 768 px on the long side, JPEG 0.75. A 3 s clip sends about 20 KB. Photos count as a 30 s still with one frame.
- **Clip descriptions are cached on the phone** (IndexedDB `daily-cut-ai`), keyed by a hash of the file (size, type, first/middle/last MB) plus the prompt version and model. Rebuilding a draft re-runs only the planning call.
- **Up to 3 clip analyses run at once**, then one planning call.
- Everything is in one place for each concern: model and limits in `src/ai/config.ts`, schemas in `src/ai/schemas.ts` (shared by the routes, the client, the validator and the eval), prompts in `src/ai/prompts/`.

### Claude API choices
- **Model `claude-opus-5-5`**, set once in `src/ai/config.ts`. Effort is explicit: `low` for clip analysis, `high` for edit planning (Opus 5.5 defaults to `medium`, so leaving it out would change behaviour).
- **Structured output** with `messages.parse` and the Zod schemas. The SDK's Zod helper throws when the output doesn't match, which would lose the draft, so the routes wrap it in a lenient parser that returns the raw JSON plus the schema errors. Our own validator and repair step then decide what to do.
- **The beta namespace** (`client.beta.messages.parse`) is used because server-side refusal fallback (`fallbacks: "default"`, beta `server-side-fallback-2026-07-01`) only exists there. `stop_reason` is still checked: a refusal or `max_tokens` is treated as a failed attempt.
- **`max_tokens`**: 8,000 for analysis, 16,000 for planning. The SDK refuses non-streaming requests that could run past about 21,000, and a plan for a 90 s voiceover is far smaller than that.
- **System prompts are marked for caching** (`cache_control: ephemeral`). Opus 5.5 caches nothing under 512 tokens. The edit-director prompt is about 550 tokens; the clip-analyst prompt is about 450, so it may not cache at all. Not checked yet: the first real run's `cache_read_input_tokens` in the `[ai-usage]` log will show it. The saving is small either way (about $0.002 per clip).
- **No prefill and no temperature** (Opus 5.5 rejects both).
- **Clip IDs are shortened to `c1`, `c2`…** in the planning message and mapped back in code. Asset IDs are long UUIDs; short aliases are cheaper and harder to mistype.
- **Usage is logged** on the server as `[ai-usage]` JSON lines (kept in production builds) and returned to the phone, where the draft card has a "cost" panel with the estimated spend for that video.

### Passcode and daily cap
- The routes only work after the passcode (`DAILY_CUT_PASSCODE`) has been entered once. The server sets an httpOnly, SameSite=Strict cookie scoped to `/api/ai`; its value is an HMAC of a fixed label keyed by the passcode, so it isn't the passcode and changing the passcode logs every phone out.
- 10 wrong passcodes per hour per server, then it locks for the rest of the hour.
- **Daily cap** (`DAILY_CUT_AI_DAILY_CAP`, default 150 calls). It is counted in memory, per server instance, and resets at midnight UTC or on restart. That's enough to stop a runaway loop on a single-user app; a shared counter (e.g. a KV store) is needed if this is ever hosted on several instances.
- Without a key the routes answer 503 "No Claude API key is set on the server". The phone then offers "Build a simple draft instead".

### Validation, repair, retry, fallback
- **Hard errors** (the plan can't be used as is): no shots, unknown clip, a gap or overlap between shots, a start or end gap, a shot running past the voiceover, a source window outside the clip, a source length that doesn't match the shot length, a shot shorter than 0.8 s.
- **Warnings** (shown but not fatal): shots over 6 s, cuts in the middle of a word, footage flagged as showing a face, poor footage, overlay and title rules.
- **Repair before retry.** Small problems are fixed in code (`src/ai/repair.ts`): gaps and overlaps up to 1 s, mid-word cuts snapped to the nearest pause that keeps both shots inside their clips, short shots merged into a neighbour that has room, source windows fitted to the clip, overlays trimmed. Anything bigger (an unknown clip, a gap over 1 s, an edge gap over 3 s, more than a third of shots merged, a shot longer than its clip) counts as a major problem.
- **One retry.** A plan with a major problem goes back to Claude once, with its own previous answer and the list of problems. If the second plan also fails, the deterministic fallback is used, and the draft says so.
- **The fallback planner** (`src/ai/fallback.ts`) cuts on pauses every 1.5–3.5 s, never leaving a shot under 0.8 s, and walks the clips in order, preferring footage that hasn't been shown yet. It ignores meaning, so its match score is low, but it is always valid. It is also what "Build a simple draft instead" uses.

### Eval
- `bun run eval` scores plans for 6 fixture days in `fixtures/days/` (6–8 clips each, plus a single-clip day). The edge cases: silence at the start and end, a topic change mid-voiceover, clips with two scenes, far less footage than voiceover (15 s of clips for 50 s of talk), clips unrelated to what's said, one clip only, and a one-sentence voiceover.
- Clips are generated with ffmpeg as title cards (`bun run fixtures`), so they are small and not committed. Each day has a scripted transcript and hand-written labels saying which clip fits which sentence.
- Metrics:
  - **Coverage validity**: no hard errors after repair. Target 100%.
  - **Match accuracy**: for each sentence, does the shot on screen at its middle use a clip labelled as fitting it. Target ≥80%.
  - **Pacing**: shots between 1.2 and 4 s.
  - **Variety**: shots that don't reuse footage while unseen footage of that length is still available.
  - **Face seconds**: time on screen of footage flagged as showing a face. Target 0.
- Planners: `fallback`, `oracle` (a naive plan that always picks a correct clip, pushed through the same repair step, to check the metrics and repair), and `claude` (the real routes).

  | Planner | Validity | Match | Pacing | Variety | Face |
  |---|---|---|---|---|---|
  | fallback | 100% (6/6) | 31% (13/42) | 100% | 96% | 0 s |
  | oracle (sanity check) | 100% (6/6) | 100% (42/42) | 75% | 61% | 0 s |
  | claude | not run yet | | | | |

  The fallback's 31% is the floor a real plan should beat; the oracle shows that repair keeps even a careless plan valid and that the metrics can tell a good match from a bad one.
- **The Claude eval has not been run** because this environment has no API credentials. `bun run eval --planner claude --catalog claude --confirm` does it; it prints an estimate first ($2.85–$4.65 for all 6 days: 35 clip analyses at low effort and 6–12 planning calls at high effort) and refuses to call the API without `--confirm`. Real cost and time per video are not measured yet.
- Unit tests: `bun run test` (validator, repair, fallback, frame timing, the Claude call wrapper with a fake client, and the eval metrics).

### Other changes
- The editor's thumbnail update now waits for the GPU renderer and skips empty timelines. Reloading Today logged "GPU context not initialized" without it.
- Prompts are plain `.md` files imported as strings: a tiny Turbopack loader for the app and a Bun preload for tests and the eval. The version constants live apart from the prompt text, so the client bundle (which needs the version for its cache key) doesn't pull in the prompts.
- If your shell sets `ANTHROPIC_BASE_URL` (Claude Code sessions do), the SDK will send requests there. Start the server and the eval with it unset.

## Phase 1: Today flow, recorder, transcription

### How a day is stored
- **Each day is an ordinary editor project** named like "Day 3 · Thu 17 Dec", set to 1080×1920. The clips and the voiceover are imported straight into it, so nothing is stored twice and "Open in editor" shows today's material.
- **A small day record** (`src/daily/`, IndexedDB database `daily-cut-days`) holds what the editor doesn't track: the date, day number, which asset is the voiceover, and the transcript. The clips are simply the project's video and image assets, so removing a clip in the editor removes it from Today too. Records whose project has been deleted are cleaned up automatically.
- **Day number = how many days have been recorded**, including today, not days since the first one, so a skipped day doesn't jump the count. It's set when the day is created; changing the rule later means changing `findToday()` in `day-session.ts`.
- **A day starts when you first add a clip or record.** Opening the app doesn't create an empty project.

### Screens
- `/` now opens `/today` (and the installed app starts there). The projects list is linked from the top of the page.
- The Today screen has three steps (clips, voiceover, transcript) and one action pinned to the bottom, "Open in editor". The automatic "Build my draft" action arrived in Phase 2 (see above); putting the draft on the timeline is Phase 3.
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
