# Runtime prompt changelog

One change at a time. Each entry says what changed, why, and the eval scores
(`bun run eval`) before and after. The version in the file name is recorded in
every saved ClipDescription and EditPlan.

The prompts are only part of what the model sees. The code also builds the
user message (frame labels, transcript and catalog layout) in
`src/app/api/ai/_lib/messages.ts`; changes there are logged here too.

## clip-analyst.v1, edit-director.v1 (Phase 2)

- Taken verbatim from Appendix A and B of BUILD_PROMPT.md.
- Message layout v1:
  - Clip analysis: one text label per frame ("Frame 3 of 9, at 3.50 s")
    followed by the JPEG, then the clip duration and the instruction to
    keep segment times inside it.
  - Edit planning: render constraints, then the clip catalog (short aliases
    c1, c2... instead of asset IDs, mapped back in code), then the transcript
    as numbered sentences, each with its time range and word timings.
- Scores: not measured yet with Claude (no credentials in the build
  environment). Baselines from the same eval:
  - fallback planner: validity 100%, match 31%, pacing 100%, variety 96%
  - oracle (sanity check): validity 100%, match 100%, pacing 75%, variety 61%
