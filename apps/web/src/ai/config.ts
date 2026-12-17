/**
 * Settings for the AI pipeline. Shared by the browser, the server routes and
 * the eval harness, so it must not import anything server-only.
 */

/** One model for both steps, so a cheaper one can be tried in one place. */
export const AI_MODEL = "claude-opus-5-5";

/**
 * Effort per step. Opus 5.5 defaults to "medium", so both are explicit.
 * Clip analysis is description, not reasoning; edit planning is the hard part.
 */
export const CLIP_ANALYSIS_EFFORT = "low" as const;
export const EDIT_PLANNING_EFFORT = "high" as const;

export const CLIP_ANALYSIS_MAX_TOKENS = 8000;
export const EDIT_PLANNING_MAX_TOKENS = 16000;

/**
 * USD per million tokens for AI_MODEL, for the cost estimate only (the bill
 * is the source of truth). Cache writes are 1.25x input for the 5-minute TTL.
 */
export const MODEL_PRICING_PER_MTOK = {
	input: 4,
	output: 20,
	cacheWrite: 5,
	cacheRead: 0.2,
};

/** How frames are taken from each clip before analysis. */
export const FRAME_SAMPLING = {
	/** Target gap between sampled frames. */
	intervalSec: 1.75,
	/** Including the first and last frame. */
	maxFrames: 12,
	/** Long edge of each JPEG. */
	longEdgePx: 768,
	jpegQuality: 0.75,
};

/** Rules the edit plan must follow; sent to the model and enforced in code. */
export const RENDER_CONSTRAINTS = {
	aspect: "9:16",
	/** Shorter shots are merged into a neighbour by the repair step. */
	minShotSec: 0.8,
	/** Longer shots are split by the repair step. */
	maxShotSec: 6,
	/** What the prompt asks for; the eval's pacing metric uses 1.2-4 s. */
	typicalShotSec: [1.5, 3.5] as const,
	maxOverlays: 3,
	maxOverlayWords: 5,
	maxTitleWords: 6,
};

/** Shots whose length is in this range count as well paced in the eval. */
export const PACING_RANGE_SEC = [1.2, 4] as const;

/** Times closer than this are treated as equal when validating. */
export const TIME_EPSILON_SEC = 0.02;
