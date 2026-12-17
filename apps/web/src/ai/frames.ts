import { ALL_FORMATS, BlobSource, CanvasSink, Input } from "mediabunny";
import { FRAME_SAMPLING } from "./config";
import type { SampledFrame } from "./schemas";

/** Images have no length; the planner may hold them for up to this long. */
export const STILL_IMAGE_DURATION_SEC = 30;

/**
 * When to take frames from a clip: the first and last frame, and evenly
 * spaced ones about every 1.75 s between, up to 12 in all.
 */
export function frameTimes(
	durationSec: number,
	{ intervalSec, maxFrames } = FRAME_SAMPLING,
): number[] {
	if (!(durationSec > 0)) return [0];
	// The very end often has no frame; stay a little before it.
	const last = Math.max(0, durationSec - Math.min(0.1, durationSec / 10));
	if (last < 0.2) return [0];
	const count = Math.min(
		maxFrames,
		Math.max(2, Math.ceil(last / intervalSec) + 1),
	);
	return Array.from(
		{ length: count },
		(_, index) => Math.round(((last * index) / (count - 1)) * 1000) / 1000,
	);
}

/** Output size with the long edge at most `longEdge`, keeping the shape. */
export function scaledSize(
	width: number,
	height: number,
	longEdge = FRAME_SAMPLING.longEdgePx,
): { width: number; height: number } {
	const scale = Math.min(1, longEdge / Math.max(width, height));
	return {
		width: Math.max(2, Math.round(width * scale)),
		height: Math.max(2, Math.round(height * scale)),
	};
}

async function canvasToJpegBase64(
	canvas: HTMLCanvasElement | OffscreenCanvas,
): Promise<string> {
	const blob =
		canvas instanceof HTMLCanvasElement
			? await new Promise<Blob | null>((resolve) =>
					canvas.toBlob(resolve, "image/jpeg", FRAME_SAMPLING.jpegQuality),
				)
			: await canvas.convertToBlob({
					type: "image/jpeg",
					quality: FRAME_SAMPLING.jpegQuality,
				});
	if (!blob) throw new Error("Couldn't encode a frame.");
	const bytes = new Uint8Array(await blob.arrayBuffer());
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(binary);
}

/**
 * Frames from a video file as small JPEGs with their timestamps. Decodes
 * with WebCodecs (mediabunny) where the browser can, and otherwise seeks a
 * <video> element, which is slower but works for any format it can play.
 */
export async function sampleVideoFrames({
	file,
	durationSec,
}: {
	file: Blob;
	durationSec: number;
}): Promise<SampledFrame[]> {
	const times = frameTimes(durationSec);
	try {
		const frames = await sampleWithWebCodecs(file, times);
		if (frames.length > 0) return frames;
	} catch {
		// Fall through to the <video> element.
	}
	return sampleWithVideoElement(file, times);
}

async function sampleWithWebCodecs(
	file: Blob,
	times: number[],
): Promise<SampledFrame[]> {
	const input = new Input({
		source: new BlobSource(file),
		formats: ALL_FORMATS,
	});
	try {
		const track = await input.getPrimaryVideoTrack();
		if (!track || !(await track.canDecode())) return [];
		const size = scaledSize(track.displayWidth, track.displayHeight);
		const sink = new CanvasSink(track, { ...size, fit: "fill" });
		const frames: SampledFrame[] = [];
		let index = 0;
		for await (const wrapped of sink.canvasesAtTimestamps(times)) {
			const timeSec = times[index++];
			if (!wrapped) continue;
			frames.push({
				timeSec,
				jpegBase64: await canvasToJpegBase64(wrapped.canvas),
			});
		}
		return frames;
	} finally {
		input.dispose();
	}
}

async function sampleWithVideoElement(
	file: Blob,
	times: number[],
): Promise<SampledFrame[]> {
	const url = URL.createObjectURL(file);
	const video = document.createElement("video");
	video.muted = true;
	video.playsInline = true;
	video.preload = "auto";
	video.src = url;
	try {
		await new Promise<void>((resolve, reject) => {
			video.onloadeddata = () => resolve();
			video.onerror = () =>
				reject(new Error("This browser can't read that video."));
		});
		const size = scaledSize(video.videoWidth || 720, video.videoHeight || 1280);
		const canvas = document.createElement("canvas");
		canvas.width = size.width;
		canvas.height = size.height;
		const context = canvas.getContext("2d");
		if (!context) throw new Error("Could not get canvas context");
		const frames: SampledFrame[] = [];
		for (const timeSec of times) {
			await new Promise<void>((resolve) => {
				const done = () => {
					video.removeEventListener("seeked", done);
					resolve();
				};
				video.addEventListener("seeked", done);
				video.currentTime = timeSec;
			});
			context.drawImage(video, 0, 0, size.width, size.height);
			frames.push({ timeSec, jpegBase64: await canvasToJpegBase64(canvas) });
		}
		return frames;
	} finally {
		video.removeAttribute("src");
		video.load();
		URL.revokeObjectURL(url);
	}
}

/** A still image as one frame. */
export async function sampleImageFrame(file: Blob): Promise<SampledFrame[]> {
	const bitmap = await createImageBitmap(file);
	try {
		const size = scaledSize(bitmap.width, bitmap.height);
		const canvas = document.createElement("canvas");
		canvas.width = size.width;
		canvas.height = size.height;
		const context = canvas.getContext("2d");
		if (!context) throw new Error("Could not get canvas context");
		context.drawImage(bitmap, 0, 0, size.width, size.height);
		return [{ timeSec: 0, jpegBase64: await canvasToJpegBase64(canvas) }];
	} finally {
		bitmap.close();
	}
}
