/**
 * Footage analysis for auto-edit v2 (docs/auto-edit-v2.md, stage 1): from
 * small grey frames of a clip, how good each part looks and where the clip
 * splits into separate moments. Pure functions on pixel arrays, so they run
 * the same in the browser and in tests.
 */

/** One decoded frame as 8-bit luma, row by row. */
export interface GrayFrame {
	timeSec: number;
	width: number;
	height: number;
	data: Uint8Array;
}

export interface FrameStats {
	timeSec: number;
	/** Mean brightness, 0 (black) to 1 (white). */
	brightness: number;
	/** Standard deviation of brightness, 0 to about 0.5. */
	contrast: number;
	/** Variance of the Laplacian on a 0-1 scale: higher is sharper. */
	sharpness: number;
	/** Share of pixels crushed to black or blown to white. */
	clipped: number;
}

export interface FrameChange {
	/** Time of the later frame. */
	timeSec: number;
	/**
	 * How far the picture moved on screen since the earlier frame, in shares
	 * of the width and height (a camera turning right moves it left).
	 */
	shiftX: number;
	shiftY: number;
	/** Mean difference left after undoing the shift, 0 to 1: things moving or a new scene. */
	residual: number;
}

export type MotionKind = "still" | "moving" | "shaky";

export interface Moment {
	startSec: number;
	endSec: number;
	/** 0 (unusable) to 1 (sharp, well exposed, steady). */
	quality: number;
	motion: MotionKind;
	sharpness: number;
	brightness: number;
	/** How jittery the camera is, in shares of the frame per second. */
	shake: number;
}

export const FOOTAGE_ANALYSIS = {
	/** Frames decoded per second of clip. */
	framesPerSec: 4,
	/** Frame size: small, but enough to see blur and shake. */
	width: 72,
	height: 128,
	/** Largest whole-frame shift looked for, in pixels at that size. */
	maxShiftPx: 6,
	/** Residual change above this between two frames is a new scene. */
	sceneCutResidual: 0.14,
	/** Moments shorter than this join a neighbour. */
	minMomentSec: 1,
	/** Shake (jitter per second) above this is "shaky", pans and drift aside. */
	shakyAbove: 0.12,
	/** Below this much change per second a moment counts as still. */
	stillBelow: 0.01,
	/** Brightness outside this range starts to cost quality. */
	goodBrightness: [0.2, 0.75] as [number, number],
	/** Sharpness at or above this counts as fully sharp. */
	sharpEnough: 0.03,
};

// ---------------------------------------------------------------- frames

function pixel(frame: GrayFrame, x: number, y: number): number {
	return frame.data[y * frame.width + x];
}

export function frameStats(frame: GrayFrame): FrameStats {
	const { width, height, data } = frame;
	const count = width * height;
	let sum = 0;
	let sumSq = 0;
	let clipped = 0;
	for (let i = 0; i < count; i++) {
		const v = data[i] / 255;
		sum += v;
		sumSq += v * v;
		if (data[i] <= 6 || data[i] >= 249) clipped++;
	}
	const mean = sum / count;
	const variance = Math.max(0, sumSq / count - mean * mean);

	// Laplacian (4-neighbour) over the inner pixels.
	let lapSum = 0;
	let lapSq = 0;
	let lapCount = 0;
	for (let y = 1; y < height - 1; y++) {
		for (let x = 1; x < width - 1; x++) {
			const lap =
				(4 * pixel(frame, x, y) -
					pixel(frame, x - 1, y) -
					pixel(frame, x + 1, y) -
					pixel(frame, x, y - 1) -
					pixel(frame, x, y + 1)) /
				255;
			lapSum += lap;
			lapSq += lap * lap;
			lapCount++;
		}
	}
	const lapMean = lapCount ? lapSum / lapCount : 0;
	const sharpness = lapCount
		? Math.max(0, lapSq / lapCount - lapMean * lapMean)
		: 0;

	return {
		timeSec: frame.timeSec,
		brightness: mean,
		contrast: Math.sqrt(variance),
		sharpness,
		clipped: clipped / count,
	};
}

/**
 * How the picture moved from `a` to `b`: the whole-frame shift that lines
 * them up best (camera movement), and what's left over (things moving, or a
 * different scene). Compared on every other pixel, inside a border.
 */
export function frameChange(
	a: GrayFrame,
	b: GrayFrame,
	maxShift = FOOTAGE_ANALYSIS.maxShiftPx,
): FrameChange {
	const { width, height } = a;
	let best = { dx: 0, dy: 0, sad: Number.POSITIVE_INFINITY };
	for (let dy = -maxShift; dy <= maxShift; dy++) {
		for (let dx = -maxShift; dx <= maxShift; dx++) {
			let sad = 0;
			let n = 0;
			for (let y = maxShift; y < height - maxShift; y += 2) {
				for (let x = maxShift; x < width - maxShift; x += 2) {
					sad += Math.abs(pixel(a, x, y) - pixel(b, x + dx, y + dy));
					n++;
				}
			}
			const mean = sad / Math.max(1, n);
			// Ties go to the smaller shift, so a flat picture reads as still.
			const better =
				mean < best.sad - 1e-9 ||
				(Math.abs(mean - best.sad) <= 1e-9 &&
					Math.abs(dx) + Math.abs(dy) < Math.abs(best.dx) + Math.abs(best.dy));
			if (better) best = { dx, dy, sad: mean };
		}
	}
	return {
		timeSec: b.timeSec,
		// b at (x + dx) matches a at x: the picture moved by dx on screen.
		shiftX: best.dx / width,
		shiftY: best.dy / height,
		residual: best.sad / 255,
	};
}

// ---------------------------------------------------------------- quality

function clamp01(value: number): number {
	return Math.min(1, Math.max(0, value));
}

/** How good one frame looks on its own, 0 to 1. */
export function frameQuality(stats: FrameStats): number {
	const [low, high] = FOOTAGE_ANALYSIS.goodBrightness;
	const exposure =
		stats.brightness < low
			? clamp01(stats.brightness / low)
			: stats.brightness > high
				? clamp01((1 - stats.brightness) / (1 - high))
				: 1;
	const sharp = clamp01(
		Math.sqrt(stats.sharpness / FOOTAGE_ANALYSIS.sharpEnough),
	);
	const contrast = clamp01(stats.contrast / 0.12);
	const notClipped = clamp01(1 - stats.clipped * 2);
	return exposure * (0.35 + 0.65 * sharp) * (0.5 + 0.5 * contrast) * notClipped;
}

// ---------------------------------------------------------------- moments

/** Per-frame numbers: all that moments are built from, and small enough to keep. */
export interface Analysed {
	stats: FrameStats[];
	/** Between each frame and the one before it (one fewer than stats). */
	changes: FrameChange[];
}

export function analyseFrames(frames: GrayFrame[]): Analysed {
	const stats = frames.map(frameStats);
	const changes: FrameChange[] = [];
	for (let i = 1; i < frames.length; i++) {
		changes.push(frameChange(frames[i - 1], frames[i]));
	}
	return { stats, changes };
}

/**
 * Camera jitter over a run of frame changes: how much the shift changes from
 * one step to the next, per second. A steady pan has a constant shift and
 * scores near zero; handheld wobble keeps changing direction.
 */
function jitter(changes: FrameChange[]): number {
	if (changes.length < 2) return 0;
	let total = 0;
	for (let i = 1; i < changes.length; i++) {
		const dt = Math.max(1e-3, changes[i].timeSec - changes[i - 1].timeSec);
		total +=
			Math.hypot(
				changes[i].shiftX - changes[i - 1].shiftX,
				changes[i].shiftY - changes[i - 1].shiftY,
			) / dt;
	}
	return total / (changes.length - 1);
}

function describe(
	startSec: number,
	endSec: number,
	stats: FrameStats[],
	changes: FrameChange[],
): Moment {
	const inside = stats.filter(
		(s) => s.timeSec >= startSec - 1e-6 && s.timeSec < endSec - 1e-6,
	);
	const steps = changes.filter(
		(c) => c.timeSec > startSec + 1e-6 && c.timeSec < endSec - 1e-6,
	);
	const mean = (values: number[]) =>
		values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
	const shake = jitter(steps);
	const dt = 1 / FOOTAGE_ANALYSIS.framesPerSec;
	const movement = mean(
		steps.map((c) => (Math.hypot(c.shiftX, c.shiftY) + c.residual) / dt),
	);
	const motion: MotionKind =
		shake > FOOTAGE_ANALYSIS.shakyAbove
			? "shaky"
			: movement < FOOTAGE_ANALYSIS.stillBelow
				? "still"
				: "moving";
	const shakePenalty = clamp01(
		(shake - FOOTAGE_ANALYSIS.shakyAbove / 2) / FOOTAGE_ANALYSIS.shakyAbove,
	);
	return {
		startSec,
		endSec,
		quality: mean(inside.map(frameQuality)) * (1 - 0.6 * shakePenalty),
		motion,
		sharpness: mean(inside.map((s) => s.sharpness)),
		brightness: mean(inside.map((s) => s.brightness)),
		shake,
	};
}

/**
 * Splits a clip into moments at scene changes, and describes each one.
 * `frames` are in time order; `durationSec` is the clip's (picture) length.
 */
export function findMoments(
	frames: GrayFrame[],
	durationSec: number,
): Moment[] {
	if (frames.length === 0 || durationSec <= 0) return [];
	return momentsFrom(analyseFrames(frames), durationSec);
}

/**
 * Moments from per-frame numbers already worked out, so a saved analysis
 * can be re-read with new settings without the frames.
 */
export function momentsFrom(
	{ stats, changes }: Analysed,
	durationSec: number,
): Moment[] {
	if (stats.length === 0 || durationSec <= 0) return [];

	// Cut points: halfway between two frames whose picture jumps.
	const cuts = [0];
	for (const [i, change] of changes.entries()) {
		if (change.residual > FOOTAGE_ANALYSIS.sceneCutResidual) {
			cuts.push((stats[i].timeSec + stats[i + 1].timeSec) / 2);
		}
	}
	cuts.push(durationSec);

	// Too-short pieces join the neighbour they're most like.
	let bounds = cuts
		.slice(0, -1)
		.map((start, i) => [start, cuts[i + 1]] as [number, number])
		.filter(([start, end]) => end - start > 1e-6);
	let merged = true;
	while (merged && bounds.length > 1) {
		merged = false;
		const index = bounds.findIndex(
			([start, end]) => end - start < FOOTAGE_ANALYSIS.minMomentSec,
		);
		if (index < 0) break;
		const join =
			index === 0
				? 1
				: index === bounds.length - 1
					? index - 1
					: bounds[index - 1][1] - bounds[index - 1][0] <=
							bounds[index + 1][1] - bounds[index + 1][0]
						? index - 1
						: index + 1;
		const [a, b] = [Math.min(index, join), Math.max(index, join)];
		bounds = [
			...bounds.slice(0, a),
			[bounds[a][0], bounds[b][1]],
			...bounds.slice(b + 1),
		];
		merged = true;
	}

	return bounds.map(([start, end]) => describe(start, end, stats, changes));
}
