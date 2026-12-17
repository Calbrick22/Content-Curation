import { z } from "zod";

/*
 * One set of Zod schemas for three jobs: the structured-output format sent to
 * Claude, validation of what comes back (and of what the browser sends the
 * server), and the TypeScript types. Schemas sent to the API avoid length
 * and range constraints, which structured outputs don't support; those rules
 * live in the validator instead.
 */

// ---------------------------------------------------------------- clip analysis

export const SegmentFlagsSchema = z.object({
	faceVisible: z
		.boolean()
		.describe("A person's face is clearly visible and identifiable."),
	shaky: z.boolean(),
	dark: z.boolean(),
	blurry: z.boolean(),
	static: z.boolean().describe("Almost nothing moves or changes."),
});

export const ClipSegmentSchema = z.object({
	startSec: z.number(),
	endSec: z.number(),
	description: z.string(),
	usability: z.enum(["good", "ok", "poor"]),
	flags: SegmentFlagsSchema,
});

/** What the Clip Analyst returns for one clip. */
export const ClipAnalysisOutputSchema = z.object({
	summary: z.string().describe("One plain sentence."),
	setting: z.string(),
	activity: z.string(),
	visibleText: z
		.array(z.string())
		.describe("Readable on-screen text, verbatim. Empty if none."),
	tags: z
		.array(z.string())
		.describe("3 to 10 lower-case words a narrator might say."),
	mood: z.string().nullable().describe("Only when visible, else null."),
	segments: z.array(ClipSegmentSchema),
	confidence: z.enum(["high", "medium", "low"]),
});

/** A clip's description as stored and passed to edit planning. */
export const ClipDescriptionSchema = ClipAnalysisOutputSchema.extend({
	clipId: z.string(),
	durationSec: z.number(),
	promptVersion: z.string(),
});

export type SegmentFlags = z.infer<typeof SegmentFlagsSchema>;
export type ClipSegment = z.infer<typeof ClipSegmentSchema>;
export type ClipAnalysisOutput = z.infer<typeof ClipAnalysisOutputSchema>;
export type ClipDescription = z.infer<typeof ClipDescriptionSchema>;

// ---------------------------------------------------------------- edit planning

export const MatchTypeSchema = z.enum(["literal", "thematic", "filler"]);

export const ShotSchema = z.object({
	vStartSec: z.number().describe("Start of the voiceover stretch."),
	vEndSec: z.number().describe("End of the voiceover stretch."),
	clipId: z.string(),
	sourceInSec: z.number(),
	sourceOutSec: z.number(),
	matchType: MatchTypeSchema,
	reason: z.string(),
});

export const OverlaySchema = z.object({
	atSec: z.number(),
	durationSec: z.number(),
	text: z.string(),
});

/** What the Edit Director returns. */
export const EditPlanOutputSchema = z.object({
	title: z.string(),
	shots: z.array(ShotSchema),
	overlays: z.array(OverlaySchema),
});

/** model: Claude planned it. on-device: matched on the phone. fallback: clips in order. */
export const PlanOriginSchema = z.enum(["model", "on-device", "fallback"]);

/** A checked plan, ready to apply to the timeline. */
export const EditPlanSchema = EditPlanOutputSchema.extend({
	promptVersion: z.string(),
	origin: PlanOriginSchema,
	/** Model calls made, including the retry. 0 for a fallback-only plan. */
	attempts: z.number().int(),
	/** What the repair step changed, for the dev panel and evals. */
	repairs: z.array(z.string()),
	/** Why a model plan was rejected, when origin is "fallback". */
	rejectedBecause: z.array(z.string()),
});

export type MatchType = z.infer<typeof MatchTypeSchema>;
export type Shot = z.infer<typeof ShotSchema>;
export type Overlay = z.infer<typeof OverlaySchema>;
export type EditPlanOutput = z.infer<typeof EditPlanOutputSchema>;
export type EditPlan = z.infer<typeof EditPlanSchema>;

// ---------------------------------------------------------------- transcript

export const TimedWordSchema = z.object({
	text: z.string(),
	start: z.number(),
	end: z.number(),
});

export const TimedTranscriptSchema = z.object({
	/** Length of the voiceover audio, which can run past the last word. */
	durationSec: z.number().positive(),
	words: z.array(TimedWordSchema).max(5000),
});

export type TimedWord = z.infer<typeof TimedWordSchema>;
export type TimedTranscript = z.infer<typeof TimedTranscriptSchema>;

// ---------------------------------------------------------------- usage

export const AiStepSchema = z.enum(["clip-analysis", "edit-planning"]);

export const AiUsageSchema = z.object({
	step: AiStepSchema,
	/** The model asked for. */
	model: z.string(),
	/** The model that answered; differs when the refusal fallback ran. */
	servedBy: z.string(),
	inputTokens: z.number(),
	outputTokens: z.number(),
	cacheReadTokens: z.number(),
	cacheWriteTokens: z.number(),
	/** Estimate from MODEL_PRICING_PER_MTOK. */
	costUsd: z.number(),
	ms: z.number(),
	stopReason: z.string().nullable(),
	at: z.string(),
});

export type AiStep = z.infer<typeof AiStepSchema>;
export type AiUsage = z.infer<typeof AiUsageSchema>;

// ---------------------------------------------------------------- route bodies

/** Base64 JPEG, without the data: prefix. About 400 KB of base64 at most. */
const JpegBase64Schema = z
	.string()
	.min(100)
	.max(550_000)
	.regex(/^[A-Za-z0-9+/]+={0,2}$/);

export const SampledFrameSchema = z.object({
	timeSec: z.number().min(0),
	jpegBase64: JpegBase64Schema,
});

export const AnalyzeClipRequestSchema = z.object({
	clipId: z.string().min(1).max(200),
	durationSec: z.number().positive().max(3600),
	frames: z.array(SampledFrameSchema).min(1).max(16),
});

export const AnalyzeClipResponseSchema = z.object({
	description: ClipDescriptionSchema,
	usage: AiUsageSchema,
});

export const PlanEditRequestSchema = z.object({
	transcript: TimedTranscriptSchema,
	catalog: z.array(ClipDescriptionSchema).min(1).max(60),
});

export const PlanEditResponseSchema = z.object({
	plan: EditPlanSchema,
	usage: z.array(AiUsageSchema),
});

export type SampledFrame = z.infer<typeof SampledFrameSchema>;
export type AnalyzeClipRequest = z.infer<typeof AnalyzeClipRequestSchema>;
export type AnalyzeClipResponse = z.infer<typeof AnalyzeClipResponseSchema>;
export type PlanEditRequest = z.infer<typeof PlanEditRequestSchema>;
export type PlanEditResponse = z.infer<typeof PlanEditResponseSchema>;
