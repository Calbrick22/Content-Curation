/**
 * The day export for tuning the auto-edit (docs/auto-edit-v2.md): what one
 * day's footage and edit looked like, without the videos or the voice. It
 * holds the transcript, small preview frames, the footage analysis, the
 * matching model's frame vectors, the draft, the cut as finally edited, and
 * a rating. The eval (`bun run eval -- --real`) replays planners on these.
 *
 * Pure: no browser APIs, so the eval and tests read the same code.
 */
import type { FrameChange, FrameStats, Moment } from "@/ai/footage/analysis";
import type { SentenceNote } from "@/ai/local/local-planner";
import type { ClipDescription, EditPlan } from "@/ai/schemas";
import { crossfadeCuts } from "@/ai/transitions";
import type { SceneTracks } from "@/timeline";
import type {
	TranscriptionSegment,
	TranscriptionWord,
} from "@/transcription/types";
import { type MediaTime, mediaTimeToSeconds } from "@/wasm";

export const TUNING_FORMAT = "daily-cut-tuning-day";
export const TUNING_FORMAT_VERSION = 1;

/** Preview frames: about two a second, but no more than this in a day. */
export const TUNING_PREVIEWS = { perSec: 2, maxPerDay: 720 };

export interface TuningClip {
	id: string;
	name: string;
	type: "video" | "image";
	/** Position among the day's clips, in the order the planner was given them. */
	index: number;
	/** The picture's own length; 0 for a photo. */
	durationSec: number;
	/** How much of it a plan may use (less a margin at the end; 30 s for a photo). */
	plannedSec: number;
	width?: number;
	height?: number;
	fps?: number;
	/** Per-frame numbers from the footage analysis, so moments can be redone. */
	analysis: {
		framesPerSec: number;
		width: number;
		height: number;
		stats: FrameStats[];
		changes: FrameChange[];
	} | null;
	/** Moments with the settings this export was made with. */
	moments: Moment[];
	/** Small JPEGs (long edge 256 px), base64. */
	previews: Array<{ timeSec: number; jpegBase64: string }>;
	/** The matching model's frame vectors from the phone, if it made a draft. */
	embeddings: {
		model: string;
		frames: Array<{ timeSec: number; vector: string }>;
	} | null;
	/** Decode and analysis time on the phone. */
	ms: number;
	/** Set when this clip couldn't be read; the rest is then empty. */
	error?: string;
}

/** One shot of a cut, in seconds of the finished video and of its clip. */
export interface TuningShot {
	startSec: number;
	endSec: number;
	clipId: string;
	sourceInSec: number;
	sourceOutSec: number;
	/** Fades in from the shot before. */
	fadeIn: boolean;
}

export interface TuningDay {
	kind: typeof TUNING_FORMAT;
	version: number;
	exportedAt: string;
	/** The app build (git commit) where known. */
	build: string | null;
	device: { userAgent: string; analysisMs: number };
	day: { date: string; dayNumber: number };
	voiceover: { durationSec: number } | null;
	transcript: {
		text: string;
		language: string;
		modelId: string;
		words: TranscriptionWord[];
		segments: TranscriptionSegment[];
	} | null;
	clips: TuningClip[];
	/** The draft as the planner made it. */
	draft: {
		plan: EditPlan;
		catalog: ClipDescription[];
		notes: SentenceNote[];
		notices: string[];
		createdAt: string;
	} | null;
	/**
	 * What the phone's matching model made of each sentence, so a replay of
	 * an on-device draft is exact (the eval's own vectors differ a little).
	 */
	sentences: {
		model: string;
		texts: string[];
		vectors: string[];
	} | null;
	/** The cut on the timeline when exported, after any tweaks. */
	final: { shots: TuningShot[]; tweaked: boolean } | null;
	feedback: { rating: number | null; note: string };
}

// ---------------------------------------------------------------- vectors

/** A vector as base64 float32, about a third the size of JSON numbers. */
export function encodeVector(vector: number[]): string {
	const bytes = new Uint8Array(Float32Array.from(vector).buffer);
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(binary);
}

export function decodeVector(base64: string): number[] {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return Array.from(new Float32Array(bytes.buffer));
}

// ---------------------------------------------------------------- numbers

/** Rounds every number in a plain object, to keep the file small. */
export function rounded<T>(value: T, digits = 4): T {
	const factor = 10 ** digits;
	return JSON.parse(
		JSON.stringify(value, (_key, v) =>
			typeof v === "number" && !Number.isInteger(v)
				? Math.round(v * factor) / factor
				: v,
		),
	);
}

/** Every how many analysis frames to keep a preview, for a day this long. */
export function previewEvery({
	totalVideoSec,
	framesPerSec,
}: {
	totalVideoSec: number;
	framesPerSec: number;
}): number {
	const base = Math.max(1, Math.round(framesPerSec / TUNING_PREVIEWS.perSec));
	const needed = Math.ceil(
		(totalVideoSec * framesPerSec) / TUNING_PREVIEWS.maxPerDay,
	);
	return Math.max(base, needed);
}

// ---------------------------------------------------------------- timeline

const seconds = (time: number) =>
	Math.round(mediaTimeToSeconds({ time: time as MediaTime }) * 1000) / 1000;

/** The shots on the main track, as a cut. */
export function shotsFromTracks(tracks: SceneTracks): TuningShot[] {
	const fades = crossfadeCuts(tracks);
	return tracks.main.elements
		.filter((element) => element.type === "video" || element.type === "image")
		.map((element, index) => {
			const trimStart =
				element.type === "video" ? (element.trimStart as number) : 0;
			return {
				startSec: seconds(element.startTime),
				endSec: seconds((element.startTime as number) + element.duration),
				clipId: element.mediaId,
				sourceInSec: seconds(trimStart),
				sourceOutSec: seconds(trimStart + element.duration),
				fadeIn: fades.has(index),
			};
		});
}

/** Parses a tuning file, with a clear message when it isn't one. */
export function parseTuningDay(text: string): TuningDay {
	const value = JSON.parse(text) as Partial<TuningDay>;
	if (value.kind !== TUNING_FORMAT) {
		throw new Error("Not a Daily Cut tuning file.");
	}
	if (value.version !== TUNING_FORMAT_VERSION) {
		throw new Error(
			`Tuning file version ${value.version}; this build reads version ${TUNING_FORMAT_VERSION}.`,
		);
	}
	return value as TuningDay;
}
