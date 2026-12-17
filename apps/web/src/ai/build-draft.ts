import type { MediaAsset } from "@/media/types";
import {
	AiRequestError,
	getAiSession,
	requestClipAnalysis,
	requestEditPlan,
} from "./api-client";
import {
	cacheDescription,
	clipContentHash,
	getCachedDescription,
} from "./clip-cache";
import { round3 } from "./cuts";
import {
	sampleImageFrame,
	sampleVideoFrames,
	STILL_IMAGE_DURATION_SEC,
} from "./frames";
import type { SentenceNote } from "./local/local-planner";
import { fallbackOnlyPlan } from "./planner";
import type {
	AiUsage,
	ClipDescription,
	EditPlan,
	TimedTranscript,
} from "./schemas";

/*
 * The browser side of "Build my draft": sample frames from each clip, have
 * each described (or reuse a cached description), then ask for the plan.
 * Video files never leave the device; only small JPEG frames and the
 * transcript text are sent.
 */

export type DraftProgress =
	| { stage: "checking" }
	| { stage: "downloading"; loaded: number; total: number }
	| { stage: "analysing"; done: number; total: number; cached: number }
	| { stage: "planning" };

export interface DraftResult {
	plan: EditPlan;
	catalog: ClipDescription[];
	usage: AiUsage[];
	/** On-device drafts: how each sentence was matched. */
	notes?: SentenceNote[];
	/** Clips that couldn't be described and went in with their name only. */
	notices: string[];
}

/** Clips in the order they were added, with the length the planner may use. */
/**
 * The footage a plan may use: the clip's length, less a moment at the end.
 * Phones often stop the picture a little before the sound, and past the
 * last frame the player shows a still.
 */
export const CLIP_END_MARGIN_SEC = 0.25;

export function clipDuration(asset: MediaAsset): number {
	if (asset.type === "image") return STILL_IMAGE_DURATION_SEC;
	return round3(Math.max(0, (asset.duration ?? 0) - CLIP_END_MARGIN_SEC));
}

/** What the planner knows about a clip it couldn't have described. */
export function basicDescription(
	asset: MediaAsset,
	why: string,
): ClipDescription {
	const durationSec = clipDuration(asset);
	return {
		clipId: asset.id,
		durationSec,
		promptVersion: "none",
		summary: `A clip named "${asset.name}" (not described: ${why}).`,
		setting: "unknown",
		activity: "unknown",
		visibleText: [],
		tags: [],
		mood: null,
		segments: [
			{
				startSec: 0,
				endSec: durationSec,
				description: "Not described.",
				usability: "ok",
				flags: {
					faceVisible: false,
					shaky: false,
					dark: false,
					blurry: false,
					static: asset.type === "image",
				},
			},
		],
		confidence: "low",
	};
}

const CONCURRENT_ANALYSES = 3;

async function describeClip(
	asset: MediaAsset,
	usage: AiUsage[],
): Promise<{ description: ClipDescription; cached: boolean }> {
	const durationSec = clipDuration(asset);
	const hash = await clipContentHash(asset.file);
	const cached = await getCachedDescription(hash, asset.id);
	if (cached) return { description: cached, cached: true };

	const frames =
		asset.type === "image"
			? await sampleImageFrame(asset.file)
			: await sampleVideoFrames({ file: asset.file, durationSec });
	if (frames.length === 0) throw new Error("couldn't read any frames");

	const response = await requestClipAnalysis({
		clipId: asset.id,
		durationSec,
		frames,
	});
	usage.push(response.usage);
	await cacheDescription(hash, response.description);
	return { description: response.description, cached: false };
}

export class AiUnavailableError extends Error {
	constructor(
		message: string,
		readonly reason: "locked" | "not-configured" | "other",
	) {
		super(message);
	}
}

export async function buildDraftWithAi({
	clips,
	transcript,
	onProgress,
}: {
	clips: MediaAsset[];
	transcript: TimedTranscript;
	onProgress?: (progress: DraftProgress) => void;
}): Promise<DraftResult> {
	onProgress?.({ stage: "checking" });
	const session = await getAiSession();
	if (!session.configured) {
		throw new AiUnavailableError(
			"The AI draft isn't set up on this server.",
			"not-configured",
		);
	}
	if (!session.unlocked) {
		throw new AiUnavailableError(
			"Enter the passcode to use the AI draft.",
			"locked",
		);
	}

	const usage: AiUsage[] = [];
	const notices: string[] = [];
	const catalog: ClipDescription[] = new Array(clips.length);
	let done = 0;
	let cached = 0;
	let next = 0;
	let stopped: AiRequestError | null = null;
	onProgress?.({ stage: "analysing", done, total: clips.length, cached });

	const worker = async () => {
		while (next < clips.length && !stopped) {
			const index = next++;
			const asset = clips[index];
			try {
				const result = await describeClip(asset, usage);
				catalog[index] = result.description;
				if (result.cached) cached++;
			} catch (error) {
				if (error instanceof AiRequestError && error.stopsEverything) {
					stopped = error;
					return;
				}
				const why = error instanceof Error ? error.message : String(error);
				notices.push(`${asset.name}: ${why}`);
				catalog[index] = basicDescription(asset, why);
			}
			done++;
			onProgress?.({ stage: "analysing", done, total: clips.length, cached });
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(CONCURRENT_ANALYSES, clips.length) }, worker),
	);
	const stopError = stopped as AiRequestError | null;
	if (stopError) {
		throw new AiUnavailableError(
			stopError.message,
			stopError.code === "locked"
				? "locked"
				: stopError.code === "not-configured"
					? "not-configured"
					: "other",
		);
	}

	onProgress?.({ stage: "planning" });
	try {
		const response = await requestEditPlan({ transcript, catalog });
		return {
			plan: response.plan,
			catalog,
			usage: [...usage, ...response.usage],
			notices,
		};
	} catch (error) {
		if (error instanceof AiRequestError && error.code === "locked") {
			throw new AiUnavailableError(error.message, "locked");
		}
		// Clips are described and cached; the draft still gets made.
		const why = error instanceof Error ? error.message : String(error);
		return {
			plan: fallbackOnlyPlan(
				{ transcript, catalog },
				`Planning failed: ${why}`,
			),
			catalog,
			usage,
			notices,
		};
	}
}

/** A draft without the AI: clips in order, cut on gaps between words. */
export function buildDraftWithoutAi({
	clips,
	transcript,
	reason,
}: {
	clips: MediaAsset[];
	transcript: TimedTranscript;
	reason: string;
}): DraftResult {
	const catalog = clips.map((asset) =>
		basicDescription(asset, "AI draft not used"),
	);
	return {
		plan: fallbackOnlyPlan({ transcript, catalog }, reason),
		catalog,
		usage: [],
		notices: [],
	};
}
