/**
 * Runs the footage analysis on a video file in the browser: decodes small
 * frames with WebCodecs (through Mediabunny), turns them grey and hands them
 * to the pure functions in analysis.ts. The same pass can keep small colour
 * previews, for the day export used to tune the auto-edit.
 */
import { ALL_FORMATS, BlobSource, CanvasSink, Input } from "mediabunny";
import {
	analyseFrames,
	FOOTAGE_ANALYSIS,
	type GrayFrame,
	type Moment,
	momentsFrom,
} from "./analysis";

export interface ClipAnalysis {
	/** The picture's own length. */
	durationSec: number;
	moments: Moment[];
	/** How long decoding and analysis took on this device. */
	ms: number;
}

export interface PreviewFrame {
	timeSec: number;
	jpegBase64: string;
}

/** Long edge of decoded frames and previews, in pixels. */
export const PREVIEW_LONG_EDGE = 256;
const PREVIEW_JPEG_QUALITY = 0.6;

type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;
type AnyContext2D =
	| CanvasRenderingContext2D
	| OffscreenCanvasRenderingContext2D;

/** Times to sample, every 1/framesPerSec seconds, inside the clip. */
export function sampleTimes(durationSec: number): number[] {
	const step = 1 / FOOTAGE_ANALYSIS.framesPerSec;
	const times: number[] = [];
	for (let t = step / 2; t < durationSec; t += step) times.push(t);
	return times;
}

/** Size with the long edge at `longEdge`, keeping the shape. */
function fitLongEdge(width: number, height: number, longEdge: number) {
	const scale = longEdge / Math.max(width, height, 1);
	return {
		width: Math.max(2, Math.round(width * scale)),
		height: Math.max(2, Math.round(height * scale)),
	};
}

function context2d(canvas: AnyCanvas): AnyContext2D {
	const context = canvas.getContext("2d", {
		willReadFrequently: true,
	}) as AnyContext2D | null;
	if (!context) throw new Error("Could not read a frame.");
	return context;
}

function makeCanvas(width: number, height: number): AnyCanvas {
	if (typeof OffscreenCanvas !== "undefined") {
		return new OffscreenCanvas(width, height);
	}
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	return canvas;
}

/**
 * Turns a picture grey at the analysis size, cropped to fill 9:16 the way
 * the draft shows it.
 */
function grayFrom(
	source: AnyCanvas | ImageBitmap,
	target: AnyCanvas,
	timeSec: number,
): GrayFrame {
	const { width, height } = target;
	const context = context2d(target);
	const targetAspect = width / height;
	let sw = source.width;
	let sh = source.height;
	if (sw / sh > targetAspect) sw = sh * targetAspect;
	else sh = sw / targetAspect;
	context.imageSmoothingQuality = "medium";
	context.drawImage(
		source,
		(source.width - sw) / 2,
		(source.height - sh) / 2,
		sw,
		sh,
		0,
		0,
		width,
		height,
	);
	const rgba = context.getImageData(0, 0, width, height).data;
	const data = new Uint8Array(width * height);
	for (let i = 0, p = 0; i < data.length; i++, p += 4) {
		data[i] = Math.round(
			0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2],
		);
	}
	return { timeSec, width, height, data };
}

async function jpegBase64(canvas: AnyCanvas): Promise<string> {
	const blob =
		"convertToBlob" in canvas
			? await canvas.convertToBlob({
					type: "image/jpeg",
					quality: PREVIEW_JPEG_QUALITY,
				})
			: await new Promise<Blob | null>((resolve) =>
					canvas.toBlob(resolve, "image/jpeg", PREVIEW_JPEG_QUALITY),
				);
	if (!blob) throw new Error("Couldn't encode a frame.");
	const bytes = new Uint8Array(await blob.arrayBuffer());
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(binary);
}

export interface SampledClip {
	/** The picture's own length; 0 for a photo. */
	durationSec: number;
	frames: GrayFrame[];
	previews: PreviewFrame[];
}

/**
 * Small grey frames of a video for the analysis, every 1/framesPerSec
 * seconds, and a colour preview of every `previewEvery`-th one (0 for none).
 */
export async function sampleClip(
	file: Blob,
	{ previewEvery = 0 }: { previewEvery?: number } = {},
): Promise<SampledClip> {
	const input = new Input({
		source: new BlobSource(file),
		formats: ALL_FORMATS,
	});
	try {
		const track = await input.getPrimaryVideoTrack();
		if (!track || !(await track.canDecode())) {
			throw new Error("This browser can't decode that video.");
		}
		const durationSec = await track.computeDuration();
		const times = sampleTimes(durationSec);
		const sink = new CanvasSink(track, {
			...fitLongEdge(
				track.displayWidth,
				track.displayHeight,
				PREVIEW_LONG_EDGE,
			),
			fit: "fill",
		});
		const gray = makeCanvas(FOOTAGE_ANALYSIS.width, FOOTAGE_ANALYSIS.height);
		const frames: GrayFrame[] = [];
		const previews: PreviewFrame[] = [];
		let index = 0;
		for await (const wrapped of sink.canvasesAtTimestamps(times)) {
			const i = index++;
			const timeSec = times[i];
			if (!wrapped) continue;
			frames.push(grayFrom(wrapped.canvas, gray, timeSec));
			if (previewEvery > 0 && i % previewEvery === 0) {
				previews.push({
					timeSec,
					jpegBase64: await jpegBase64(wrapped.canvas),
				});
			}
		}
		return { durationSec, frames, previews };
	} finally {
		input.dispose();
	}
}

/** A photo as one grey frame and one preview. */
export async function sampleImage(file: Blob): Promise<SampledClip> {
	const bitmap = await createImageBitmap(file);
	try {
		const size = fitLongEdge(bitmap.width, bitmap.height, PREVIEW_LONG_EDGE);
		const preview = makeCanvas(size.width, size.height);
		context2d(preview).drawImage(bitmap, 0, 0, size.width, size.height);
		const gray = makeCanvas(FOOTAGE_ANALYSIS.width, FOOTAGE_ANALYSIS.height);
		return {
			durationSec: 0,
			frames: [grayFrom(preview, gray, 0)],
			previews: [{ timeSec: 0, jpegBase64: await jpegBase64(preview) }],
		};
	} finally {
		bitmap.close();
	}
}

export async function analyseClip(file: Blob): Promise<ClipAnalysis> {
	const started = performance.now();
	const { durationSec, frames } = await sampleClip(file);
	const moments = momentsFrom(analyseFrames(frames), durationSec);
	return { durationSec, moments, ms: Math.round(performance.now() - started) };
}
