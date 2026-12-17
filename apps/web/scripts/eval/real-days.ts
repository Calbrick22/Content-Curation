/**
 * Real days for the eval: tuning files exported from the phone (see
 * src/daily/tuning-format.ts), kept in fixtures/real-days/. They have no
 * labels, so they're scored with the whole-video metrics, and against the
 * cut the person ended up with and their rating.
 */
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { momentsFrom } from "@/ai/footage/analysis";
import { frameTimes } from "@/ai/frames";
import type { ClipEmbeddings } from "@/ai/local/matching";
import type { ClipDescription, TimedTranscript } from "@/ai/schemas";
import {
	decodeVector,
	parseTuningDay,
	type TuningClip,
	type TuningDay,
} from "@/daily/tuning-format";
import { type FixtureDay, FIXTURES_DIR, type Footage } from "./fixtures";
import type { ClipFootage, CutShot } from "./video-metrics";

export const REAL_DAYS_DIR = path.resolve(FIXTURES_DIR, "../real-days");

export interface RealDay {
	/** File name without extension. */
	id: string;
	data: TuningDay;
}

export function loadRealDays(
	dir = REAL_DAYS_DIR,
	only: string[] = [],
): RealDay[] {
	if (!existsSync(dir)) return [];
	const days: RealDay[] = [];
	for (const name of readdirSync(dir).sort()) {
		if (!/\.json(\.gz)?$/.test(name)) continue;
		const id = name.replace(/\.json(\.gz)?$/, "");
		if (only.length > 0 && !only.some((p) => id.includes(p))) continue;
		try {
			const raw = readFileSync(path.join(dir, name));
			const text = name.endsWith(".gz")
				? gunzipSync(raw).toString("utf8")
				: raw.toString("utf8");
			days.push({ id, data: parseTuningDay(text) });
		} catch (error) {
			console.warn(
				`Skipped ${name}: ${error instanceof Error ? error.message : error}`,
			);
		}
	}
	return days;
}

export function realTranscript(day: RealDay): TimedTranscript | null {
	const { voiceover, transcript } = day.data;
	if (!voiceover || !transcript) return null;
	return { durationSec: voiceover.durationSec, words: transcript.words };
}

/** Clips that can be planned with: read on the phone, with some length. */
export function usableClips(day: RealDay): TuningClip[] {
	return day.data.clips.filter((clip) => !clip.error && clip.plannedSec > 0);
}

/** What the phone's planner knows about each clip: its length. */
export function realCatalog(day: RealDay): ClipDescription[] {
	return usableClips(day).map((clip) => ({
		clipId: clip.id,
		durationSec: clip.plannedSec,
		promptVersion: "none",
		summary: `A clip named "${clip.name}" (not described: on-device).`,
		setting: "unknown",
		activity: "unknown",
		visibleText: [],
		tags: [],
		mood: null,
		segments: [
			{
				startSec: 0,
				endSec: clip.plannedSec,
				description: "Not described.",
				usability: "ok",
				flags: {
					faceVisible: false,
					shaky: false,
					dark: false,
					blurry: false,
					static: clip.type === "image",
				},
			},
		],
		confidence: "low",
	}));
}

/** Moments redone from the saved per-frame numbers, with today's settings. */
export function realFootage(day: RealDay): ClipFootage[] {
	return day.data.clips.map((clip) => ({
		id: clip.id,
		type: clip.type,
		moments: clip.analysis
			? momentsFrom(
					clip.analysis,
					clip.type === "image" ? clip.plannedSec : clip.durationSec,
				)
			: [],
	}));
}

/** The phone's own frame vectors, when they were made with `model`. */
export function storedEmbeddings(
	day: RealDay,
	model: string,
): ClipEmbeddings[] | null {
	const clips = usableClips(day);
	if (!clips.every((clip) => clip.embeddings?.model === model)) return null;
	return clips.map((clip) => ({
		clipId: clip.id,
		durationSec: clip.plannedSec,
		frames: (clip.embeddings?.frames ?? []).map((frame) => ({
			timeSec: frame.timeSec,
			vector: decodeVector(frame.vector),
		})),
	}));
}

/** The phone's sentence vectors, when they match the model and the texts. */
export function storedSentenceVectors(
	day: RealDay,
	model: string,
	texts: string[],
): number[][] | null {
	const stored = day.data.sentences;
	if (
		!stored ||
		stored.model !== model ||
		stored.texts.length !== texts.length ||
		stored.texts.some((text, i) => text !== texts[i])
	) {
		return null;
	}
	return stored.vectors.map(decodeVector);
}

/**
 * Preview frames nearest the times the phone would embed, for a model the
 * phone didn't run. Previews are smaller than what the phone embeds (256 px
 * against 768), which matters little to a model that looks at 224 px.
 */
export function previewsToEmbed(
	clip: TuningClip,
): Array<{ timeSec: number; jpeg: Buffer }> {
	if (clip.previews.length === 0) return [];
	const times = clip.type === "image" ? [0] : frameTimes(clip.plannedSec);
	const picked = new Map<number, { timeSec: number; jpeg: Buffer }>();
	for (const time of times) {
		let best = clip.previews[0];
		for (const preview of clip.previews) {
			if (Math.abs(preview.timeSec - time) < Math.abs(best.timeSec - time))
				best = preview;
		}
		picked.set(best.timeSec, {
			timeSec: best.timeSec,
			jpeg: Buffer.from(best.jpegBase64, "base64"),
		});
	}
	return [...picked.values()];
}

export function finalCut(day: RealDay): CutShot[] | null {
	return day.data.final?.shots ?? null;
}

// ---------------------------------------------------------------- made-up days

/**
 * Footage analysis for a made-up day's clips, from grey frames that ffmpeg
 * decodes the way the phone does (4 a second, 72x128, cropped to fill).
 * Cached, since it takes a few seconds a day.
 */
export async function fixtureFootage(
	day: FixtureDay,
	footage: Footage,
	clipFile: (clipId: string) => string,
): Promise<ClipFootage[]> {
	const { analyseFrames, FOOTAGE_ANALYSIS } = await import(
		"@/ai/footage/analysis"
	);
	const cacheFile = path.join(
		FIXTURES_DIR,
		".cache",
		"footage",
		footage,
		`${day.id}.json`,
	);
	if (existsSync(cacheFile)) {
		const cached = JSON.parse(readFileSync(cacheFile, "utf8"));
		return cached.map(
			(clip: { id: string; durationSec: number; analysis: never }) => ({
				id: clip.id,
				type: "video",
				moments: momentsFrom(clip.analysis, clip.durationSec),
			}),
		);
	}
	const { width, height, framesPerSec } = FOOTAGE_ANALYSIS;
	const saved = day.clips.map((clip) => {
		const file = clipFile(clip.id);
		const raw = execFileSync("ffmpeg", [
			"-v",
			"error",
			"-i",
			file,
			"-vf",
			`fps=${framesPerSec},scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},format=gray`,
			"-f",
			"rawvideo",
			"-",
		]);
		const size = width * height;
		const frames = [];
		for (let i = 0; (i + 1) * size <= raw.length; i++) {
			frames.push({
				timeSec: (i + 0.5) / framesPerSec,
				width,
				height,
				data: new Uint8Array(raw.subarray(i * size, (i + 1) * size)),
			});
		}
		const durationSec = clip.scenes.reduce((sum, s) => sum + s.seconds, 0);
		return { id: clip.id, durationSec, analysis: analyseFrames(frames) };
	});
	mkdirSync(path.dirname(cacheFile), { recursive: true });
	writeFileSync(cacheFile, JSON.stringify(saved));
	return saved.map((clip) => ({
		id: clip.id,
		type: "video" as const,
		moments: momentsFrom(clip.analysis, clip.durationSec),
	}));
}
