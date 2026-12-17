import type { MediaAsset } from "@/media/types";
import {
	basicDescription,
	clipDuration,
	type DraftProgress,
	type DraftResult,
} from "../build-draft";
import { clipContentHash } from "../clip-cache";
import { LOCAL_MATCH_MODEL } from "../config";
import { sampleImageFrame, sampleVideoFrames } from "../frames";
import type { TimedTranscript } from "../schemas";
import { embedJpegs, embedTexts, loadMatchModel } from "./embed-client";
import { cacheEmbeddings, getCachedEmbeddings } from "./embedding-cache";
import type { ClipEmbeddings } from "./matching";
import { planOnDevice, sentenceTexts } from "./plan-on-device";

/*
 * "Build my draft" without any AI service: the matching model runs on the
 * phone, nothing leaves the device and nothing is charged.
 */

function jpegBlob(base64: string): Blob {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return new Blob([bytes], { type: "image/jpeg" });
}

async function embedClip(asset: MediaAsset): Promise<{
	clip: ClipEmbeddings;
	cached: boolean;
}> {
	const durationSec = clipDuration(asset);
	const hash = await clipContentHash(asset.file);
	const cached = await getCachedEmbeddings(hash, LOCAL_MATCH_MODEL);
	if (cached) {
		return {
			clip: { clipId: asset.id, durationSec, frames: cached.frames },
			cached: true,
		};
	}
	const frames =
		asset.type === "image"
			? await sampleImageFrame(asset.file)
			: await sampleVideoFrames({ file: asset.file, durationSec });
	if (frames.length === 0) throw new Error("couldn't read any frames");
	const vectors = await embedJpegs(
		frames.map((frame) => jpegBlob(frame.jpegBase64)),
	);
	const clip: ClipEmbeddings = {
		clipId: asset.id,
		durationSec,
		frames: frames.map((frame, index) => ({
			timeSec: frame.timeSec,
			vector: vectors[index],
		})),
	};
	await cacheEmbeddings(hash, LOCAL_MATCH_MODEL, {
		durationSec,
		frames: clip.frames,
	});
	return { clip, cached: false };
}

export async function buildDraftOnDevice({
	clips,
	transcript,
	onProgress,
}: {
	clips: MediaAsset[];
	transcript: TimedTranscript;
	onProgress?: (progress: DraftProgress) => void;
}): Promise<DraftResult> {
	onProgress?.({ stage: "checking" });
	await loadMatchModel(LOCAL_MATCH_MODEL, (loaded, total) =>
		onProgress?.({ stage: "downloading", loaded, total }),
	);

	const catalog = clips.map((asset) => basicDescription(asset, "on-device"));
	const embedded: ClipEmbeddings[] = [];
	const notices: string[] = [];
	let cachedCount = 0;
	onProgress?.({ stage: "analysing", done: 0, total: clips.length, cached: 0 });
	// One at a time: the model already uses the whole phone.
	for (const [index, asset] of clips.entries()) {
		try {
			const { clip, cached } = await embedClip(asset);
			embedded.push(clip);
			if (cached) cachedCount++;
		} catch (error) {
			const why = error instanceof Error ? error.message : String(error);
			notices.push(`${asset.name} (${why})`);
		}
		onProgress?.({
			stage: "analysing",
			done: index + 1,
			total: clips.length,
			cached: cachedCount,
		});
	}

	onProgress?.({ stage: "planning" });
	const context = { transcript, catalog };
	const sentenceVectors = await embedTexts(sentenceTexts(context));
	const { plan, notes } = planOnDevice({
		context,
		model: LOCAL_MATCH_MODEL,
		clips: embedded,
		sentenceVectors,
	});
	return { plan, catalog, usage: [], notices, notes };
}
