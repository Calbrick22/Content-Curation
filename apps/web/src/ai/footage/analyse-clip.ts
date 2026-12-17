/**
 * Runs the footage analysis on a video file in the browser: decodes small
 * grey frames with WebCodecs (through Mediabunny) and hands them to the pure
 * functions in analysis.ts.
 */
import { ALL_FORMATS, BlobSource, CanvasSink, Input } from "mediabunny";
import {
	FOOTAGE_ANALYSIS,
	findMoments,
	type GrayFrame,
	type Moment,
} from "./analysis";

export interface ClipAnalysis {
	/** The picture's own length. */
	durationSec: number;
	moments: Moment[];
	/** How long decoding and analysis took on this device. */
	ms: number;
}

/** Times to sample, every 1/framesPerSec seconds, inside the clip. */
export function sampleTimes(durationSec: number): number[] {
	const step = 1 / FOOTAGE_ANALYSIS.framesPerSec;
	const times: number[] = [];
	for (let t = step / 2; t < durationSec; t += step) times.push(t);
	return times;
}

function toGray(
	canvas: HTMLCanvasElement | OffscreenCanvas,
	timeSec: number,
): GrayFrame {
	const { width, height } = canvas;
	const context = canvas.getContext("2d", {
		willReadFrequently: true,
	}) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
	if (!context) throw new Error("Could not read a frame.");
	const rgba = context.getImageData(0, 0, width, height).data;
	const data = new Uint8Array(width * height);
	for (let i = 0, p = 0; i < data.length; i++, p += 4) {
		data[i] = Math.round(
			0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2],
		);
	}
	return { timeSec, width, height, data };
}

/**
 * Small grey frames of a video, cropped to fill 9:16 the way the draft
 * shows it.
 */
export async function sampleGrayFrames(
	file: Blob,
): Promise<{ durationSec: number; frames: GrayFrame[] }> {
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
			width: FOOTAGE_ANALYSIS.width,
			height: FOOTAGE_ANALYSIS.height,
			fit: "cover",
		});
		const frames: GrayFrame[] = [];
		let index = 0;
		for await (const wrapped of sink.canvasesAtTimestamps(times)) {
			const timeSec = times[index++];
			if (wrapped) frames.push(toGray(wrapped.canvas, timeSec));
		}
		return { durationSec, frames };
	} finally {
		input.dispose();
	}
}

export async function analyseClip(file: Blob): Promise<ClipAnalysis> {
	const started = performance.now();
	const { durationSec, frames } = await sampleGrayFrames(file);
	const moments = findMoments(frames, durationSec);
	return { durationSec, moments, ms: Math.round(performance.now() - started) };
}
