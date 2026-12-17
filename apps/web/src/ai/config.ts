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

/**
 * On-device matching: an image-text embedding model scores how well each
 * clip's frames fit each sentence. Runs in the browser with Transformers.js,
 * and in Bun for the eval. Sizes are the download for the dtypes below.
 */
export const LOCAL_MATCH_MODELS = {
	"clip-b32": {
		id: "Xenova/clip-vit-base-patch32",
		kind: "clip",
		licence: "MIT",
		downloadMb: 153,
		/** CLIP's learned temperature. */
		logitScale: 100,
	},
	"siglip-b16": {
		id: "Xenova/siglip-base-patch16-224",
		kind: "siglip",
		licence: "Apache-2.0",
		downloadMb: 205,
		logitScale: 117,
	},
} as const;

export type LocalMatchModelKey = keyof typeof LOCAL_MATCH_MODELS;

export const LOCAL_MATCH_MODEL: LocalMatchModelKey = "clip-b32";

/** 8-bit weights for both halves of the model: a quarter of full size. */
export const LOCAL_MATCH_DTYPE = "q8" as const;

/** Tuning for the on-device planner. See DECISIONS.md for how these were set. */
export const LOCAL_PLANNER = {
	/** Shots aim for this length, within shotRangeSec, cut on word gaps. */
	targetShotSec: 2.5,
	shotRangeSec: [1.5, 3.5] as [number, number],
	/** How far a cut may move to land in a gap between words. */
	snapToGapSec: 0.6,
	/** A sentence's stretch shorter than this joins a neighbour. */
	minSpanSec: 1.2,
	/** How much of an unsure sentence's score comes from the sentences either side. */
	neighbourWeight: 0.5,
	/** 1 to combine sentence-to-clip and clip-to-sentence scores (dual softmax). */
	dualSoftmax: 0,
	/** Unsure when the best clip's share is below this or barely ahead. */
	unsureShare: 0.35,
	unsureMargin: 0.1,
	/** Taken off a clip's score when its unseen footage has run out. */
	reusePenalty: 0.25,
	/** Taken off the clip shown in the shot just before. */
	repeatPenalty: 0.05,
	/**
	 * Taken off a clip that would come straight back with different footage
	 * (a jump cut). Carrying on from where it stopped costs nothing.
	 */
	jumpCutPenalty: 0.3,
	/** Longest run of one clip's continuous footage before a cut is forced. */
	maxRunSec: 6,
	/**
	 * How much a pause counts when choosing where to cut: a cut moves away
	 * from the ideal time for a longer pause, at this many seconds of
	 * distance per second of pause.
	 */
	pauseWeight: 4,
	/**
	 * Stretches where no clip clearly fits are cut for flow instead of
	 * meaning: longer shots, each clip played through in the order filmed,
	 * and no clip back straight after itself.
	 */
	flow: {
		targetShotSec: 4,
		shotRangeSec: [2.5, 5.5] as [number, number],
		snapToGapSec: 1.2,
		/** How much the weak match scores still count, against freshness. */
		shareWeight: 0.3,
		/** Added for footage not shown yet. */
		freshBonus: 0.5,
		/** Taken off the clip shown two shots back (A-B-A). */
		returnPenalty: 0.3,
		/** Taken off per share of a clip's footage already used. */
		usedPenalty: 0.2,
		/** Taken off a clip that clearly fits a sentence still to come. */
		reservePenalty: 0.4,
	},
};
