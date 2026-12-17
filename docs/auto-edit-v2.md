# Auto-edit v2: plan

Why: the first phone tests showed the draft is limited by how it edits, not only by what it matches. The v1 planner matches each sentence to a clip with CLIP, one shot at a time, with hand-tuned penalties. It has three blind spots:

1. **Matching is weak for this kind of voiceover.** CLIP is good at concrete things ("coffee", "climbing wall") and has little to go on for "I had an idea" or "the concept is simple", which is most of a career and growth diary.
2. **It doesn't judge the footage.** Shaky, blurry, dark or static stretches get used as readily as good ones, and a long clip is one block rather than several moments.
3. **It plans greedily.** It can't open on the strongest shot, save a good one for the ending, put similar-looking shots next to each other, or spread variety across the whole video.

Everything below runs on the phone, like v1. External calls (Claude, hosted models) stay a later decision.

## Stages

### 1. Understand the footage
For each clip, decode small grey frames (about 4 per second, 72×128) and work out:
- **Per frame:** brightness, contrast, sharpness (variance of the Laplacian), clipped highlights and shadows.
- **Between frames:** how much the picture changes, and how much of that is the whole frame shifting (camera shake or a pan) rather than something moving in it.
- **Moments:** split the clip where the scene changes (a jump in the picture that isn't a pan), and trim dead time. Each moment gets a length, a quality score and a description of its motion (still, steady movement, shaky).
- The CLIP vectors from v1 attach to moments, for matching and for telling similar-looking moments apart.

Cached by the clip's content hash, so each clip is analysed once.

### 2. Understand the voiceover
Split the transcript into beats (sentences, long ones at clauses), then mark each beat:
- **Concrete** (names something that could be on screen: CLIP's text side can rate this against a vocabulary of everyday things) or **abstract**.
- **Role:** the opening hook (first beat), the payoff (last beat), and the body.
- **Energy:** speaking rate and pauses, to set the pace of cuts.

### 3. Plan the whole video at once
Choose an ordered list of moments to cover the voiceover, scored as a whole:
- **Match** on concrete beats only; abstract beats get flow instead.
- **Quality** of each moment, with the best moments for the hook and the payoff.
- **Variety:** unseen footage first, no clip back straight after itself, spread across clips.
- **Continuity:** consecutive shots that look alike (colour, brightness, CLIP vectors) cut smoothly; very different ones get a hard cut on a beat or a fade.
- **Pacing:** shot length follows the speech, with cuts on pauses.
- **Hard rules:** no stutters, no footage at the very end of a clip, no clip on screen twice at once.

Solved with dynamic programming or beam search over beats. The search is small (tens of beats, tens of moments), so it's fast on a phone.

### 4. Transitions from the plan
Hard cuts on a new beat with a match, fades through flowing stretches, and a fade where two shots look very different mid-beat. Zoom direction chosen to follow on from the shot before.

### 5. Capture guidance (later)
Most of the quality comes from the footage. The Today screen can suggest what to film (a wide shot, two or three details, something moving, held for 3–5 s) and say after analysis which clips were too shaky or dark to use.

## How it gets tuned

The test days in `fixtures/days/` are stills turned into short videos, which can't show shake, motion or long clips. Tuning needs real days:
- **Day export for tuning:** a button that saves a day's analysis rather than its videos: the transcript, small frames (about 2 per second, 160 px), moment data and clip lengths. That's a few MB, small enough to commit to `fixtures/real-days/`. Video never leaves the phone unless you choose to send this file.
- The eval scores whole videos as well as matches: quality of the moments used, variety, stutters (must be 0), shot-length spread, continuity at cuts.
- You rate a few exported drafts (1 to 5, plus a note) so the scores can be checked against your taste.

## Milestones

1. **Footage analysis** (stage 1), with tests on synthetic frames and a browser check on real video. *Started.*
2. Day export for tuning, and the whole-video eval.
3. Voiceover beats (stage 2).
4. Whole-video planner (stage 3) behind a switch, compared with v1 on the eval and on your days.
5. Transitions from the plan (stage 4), then make v2 the default.
6. Capture guidance (stage 5).
