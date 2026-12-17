/**
 * Builds a day's tuning file on the phone (see tuning-format.ts). Nothing is
 * sent anywhere: the file is handed to the share sheet or downloaded, and
 * the person decides where it goes.
 */
import { clipDuration } from "@/ai/build-draft";
import { clipContentHash } from "@/ai/clip-cache";
import { LOCAL_MATCH_MODEL } from "@/ai/config";
import {
	analyseFrames,
	FOOTAGE_ANALYSIS,
	momentsFrom,
} from "@/ai/footage/analysis";
import { sampleClip, sampleImage } from "@/ai/footage/analyse-clip";
import { embedTexts, loadMatchModel } from "@/ai/local/embed-client";
import { getCachedEmbeddings } from "@/ai/local/embedding-cache";
import { sentenceTexts } from "@/ai/local/plan-on-device";
import { EditorCore } from "@/core";
import type { MediaAsset } from "@/media/types";
import { timelineHasContent } from "@/ai/apply-plan";
import { getDayClips, hasTimelineTweaks, openDay } from "./day-session";
import {
	encodeVector,
	previewEvery,
	rounded,
	shotsFromTracks,
	TUNING_FORMAT,
	TUNING_FORMAT_VERSION,
	type TuningClip,
	type TuningDay,
} from "./tuning-format";
import type { DayRecord } from "./types";

export function tuningFileName(day: DayRecord): string {
	return `daily-cut-tuning-day-${day.dayNumber}-${day.date}.json.gz`;
}

async function clipEntry(
	asset: MediaAsset,
	index: number,
	every: number,
): Promise<TuningClip> {
	const base = {
		id: asset.id,
		name: asset.name,
		type: asset.type === "image" ? ("image" as const) : ("video" as const),
		index,
		plannedSec: clipDuration(asset),
		width: asset.width,
		height: asset.height,
		fps: asset.fps,
	};
	const started = performance.now();
	try {
		const sampled =
			base.type === "image"
				? await sampleImage(asset.file)
				: await sampleClip(asset.file, { previewEvery: every });
		const analysis = analyseFrames(sampled.frames);
		const moments = momentsFrom(
			analysis,
			base.type === "image" ? base.plannedSec : sampled.durationSec,
		);
		const cached = await getCachedEmbeddings(
			await clipContentHash(asset.file),
			LOCAL_MATCH_MODEL,
		);
		return {
			...base,
			durationSec: sampled.durationSec,
			analysis: rounded({
				framesPerSec: FOOTAGE_ANALYSIS.framesPerSec,
				width: FOOTAGE_ANALYSIS.width,
				height: FOOTAGE_ANALYSIS.height,
				...analysis,
			}),
			moments: rounded(moments),
			previews: sampled.previews.map((preview) => ({
				timeSec: Math.round(preview.timeSec * 1000) / 1000,
				jpegBase64: preview.jpegBase64,
			})),
			embeddings: cached
				? {
						model: LOCAL_MATCH_MODEL,
						frames: cached.frames.map((frame) => ({
							timeSec: frame.timeSec,
							vector: encodeVector(frame.vector),
						})),
					}
				: null,
			ms: Math.round(performance.now() - started),
		};
	} catch (error) {
		return {
			...base,
			durationSec: asset.duration ?? 0,
			analysis: null,
			moments: [],
			previews: [],
			embeddings: null,
			ms: Math.round(performance.now() - started),
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

async function gzip(text: string): Promise<Blob | null> {
	if (typeof CompressionStream === "undefined") return null;
	const stream = new Blob([text])
		.stream()
		.pipeThrough(new CompressionStream("gzip"));
	return new Response(stream).blob();
}

/**
 * Reads the day's clips again (small frames only), collects the draft and
 * the cut on the timeline, and packs it all into one file.
 */
export async function buildTuningFile({
	day,
	rating,
	note,
	onProgress,
}: {
	day: DayRecord;
	rating: number | null;
	note: string;
	onProgress?: (done: number, total: number) => void;
}): Promise<{ file: File; data: TuningDay }> {
	await openDay({ day });
	const editor = EditorCore.getInstance();
	const assets = getDayClips({ day });
	const totalVideoSec = assets.reduce(
		(sum, asset) => sum + (asset.type === "video" ? (asset.duration ?? 0) : 0),
		0,
	);
	const every = previewEvery({
		totalVideoSec,
		framesPerSec: FOOTAGE_ANALYSIS.framesPerSec,
	});

	const clips: TuningClip[] = [];
	onProgress?.(0, assets.length);
	for (const [index, asset] of assets.entries()) {
		clips.push(await clipEntry(asset, index, every));
		onProgress?.(index + 1, assets.length);
	}

	// Sentence vectors from the same model on this device, when the draft was
	// made on it (the model is then already downloaded).
	let sentences: TuningDay["sentences"] = null;
	if (
		day.draft?.plan.promptVersion === `on-device:${LOCAL_MATCH_MODEL}` &&
		day.voiceover &&
		day.transcript
	) {
		try {
			const texts = sentenceTexts({
				transcript: {
					durationSec: day.voiceover.durationSec,
					words: day.transcript.words,
				},
				catalog: day.draft.catalog,
			});
			await loadMatchModel(LOCAL_MATCH_MODEL);
			const vectors = await embedTexts(texts);
			sentences = {
				model: LOCAL_MATCH_MODEL,
				texts,
				vectors: vectors.map(encodeVector),
			};
		} catch {
			// Without them the eval makes its own; a replay is then close, not exact.
		}
	}

	const tracks = timelineHasContent(editor)
		? editor.scenes.getActiveScene().tracks
		: null;
	const data: TuningDay = {
		kind: TUNING_FORMAT,
		version: TUNING_FORMAT_VERSION,
		exportedAt: new Date().toISOString(),
		build: process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA ?? null,
		device: {
			userAgent: navigator.userAgent,
			analysisMs: clips.reduce((sum, clip) => sum + clip.ms, 0),
		},
		day: { date: day.date, dayNumber: day.dayNumber },
		voiceover: day.voiceover
			? { durationSec: day.voiceover.durationSec }
			: null,
		transcript: day.transcript
			? {
					text: day.transcript.text,
					language: day.transcript.language,
					modelId: day.transcript.modelId,
					words: day.transcript.words,
					segments: day.transcript.segments,
				}
			: null,
		clips,
		draft: day.draft
			? {
					plan: day.draft.plan,
					catalog: day.draft.catalog,
					notes: day.draft.notes ?? [],
					notices: day.draft.notices,
					createdAt: day.draft.createdAt,
				}
			: null,
		sentences,
		final: tracks
			? { shots: shotsFromTracks(tracks), tweaked: hasTimelineTweaks({ day }) }
			: null,
		feedback: { rating, note: note.trim() },
	};

	const json = JSON.stringify(data);
	const packed = await gzip(json);
	const name = tuningFileName(day);
	const file = packed
		? new File([packed], name, { type: "application/gzip" })
		: new File([json], name.replace(/\.gz$/, ""), {
				type: "application/json",
			});
	return { file, data };
}
