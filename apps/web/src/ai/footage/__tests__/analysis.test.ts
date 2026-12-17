import { describe, expect, test } from "bun:test";
import {
	FOOTAGE_ANALYSIS,
	findMoments,
	frameChange,
	frameQuality,
	frameStats,
	type GrayFrame,
} from "../analysis";

const W = FOOTAGE_ANALYSIS.width;
const H = FOOTAGE_ANALYSIS.height;
const STEP = 1 / FOOTAGE_ANALYSIS.framesPerSec;

/** A detailed scene, bigger than a frame so a frame can move around in it. */
function scene(seed: number, size = 200): Float32Array {
	const out = new Float32Array(size * size);
	let state = seed * 9301 + 49297;
	const random = () => {
		state = (state * 9301 + 49297) % 233280;
		return state / 233280;
	};
	const waves = Array.from({ length: 6 }, () => ({
		fx: 0.02 + random() * 0.15,
		fy: 0.02 + random() * 0.15,
		phase: random() * 6.28,
	}));
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			let v = 0;
			for (const w of waves) v += Math.sin(x * w.fx + y * w.fy + w.phase);
			out[y * size + x] = 0.5 + v / 14 + (random() - 0.5) * 0.15;
		}
	}
	return out;
}

/** A frame cut from the scene at (ox, oy), with optional blur and dimming. */
function frame(
	source: Float32Array,
	timeSec: number,
	ox: number,
	oy: number,
	{ blur = 0, gain = 1 }: { blur?: number; gain?: number } = {},
	size = 200,
): GrayFrame {
	const data = new Uint8Array(W * H);
	for (let y = 0; y < H; y++) {
		for (let x = 0; x < W; x++) {
			let sum = 0;
			let n = 0;
			for (let by = -blur; by <= blur; by++) {
				for (let bx = -blur; bx <= blur; bx++) {
					const sx = Math.min(size - 1, Math.max(0, Math.round(ox) + x + bx));
					const sy = Math.min(size - 1, Math.max(0, Math.round(oy) + y + by));
					sum += source[sy * size + sx];
					n++;
				}
			}
			data[y * W + x] = Math.max(
				0,
				Math.min(255, Math.round((sum / n) * gain * 255)),
			);
		}
	}
	return { timeSec, width: W, height: H, data };
}

function clip(
	seconds: number,
	place: (i: number) => {
		scene: Float32Array;
		ox: number;
		oy: number;
		blur?: number;
		gain?: number;
	},
): GrayFrame[] {
	const frames: GrayFrame[] = [];
	for (let i = 0; i * STEP < seconds - 1e-9; i++) {
		const p = place(i);
		frames.push(
			frame(p.scene, i * STEP, p.ox, p.oy, { blur: p.blur, gain: p.gain }),
		);
	}
	return frames;
}

const A = scene(1);
const B = scene(2);

describe("frames", () => {
	test("a camera move is found as a whole-frame shift", () => {
		const change = frameChange(frame(A, 0, 40, 30), frame(A, STEP, 43, 28));
		expect(change.shiftX * W).toBeCloseTo(-3, 5);
		expect(change.shiftY * H).toBeCloseTo(2, 5);
		expect(change.residual).toBeLessThan(0.01);
	});

	test("a different scene leaves a big residual", () => {
		const change = frameChange(frame(A, 0, 40, 30), frame(B, STEP, 40, 30));
		expect(change.residual).toBeGreaterThan(FOOTAGE_ANALYSIS.sceneCutResidual);
	});

	test("blur and darkness cost quality", () => {
		const sharp = frameQuality(frameStats(frame(A, 0, 40, 30)));
		const blurred = frameQuality(frameStats(frame(A, 0, 40, 30, { blur: 3 })));
		const dark = frameQuality(frameStats(frame(A, 0, 40, 30, { gain: 0.12 })));
		expect(sharp).toBeGreaterThan(0.7);
		expect(blurred).toBeLessThan(sharp * 0.7);
		expect(dark).toBeLessThan(sharp * 0.5);
	});
});

describe("moments", () => {
	test("a steady shot is one still, good moment", () => {
		const moments = findMoments(
			clip(4, () => ({ scene: A, ox: 40, oy: 30 })),
			4,
		);
		expect(moments).toHaveLength(1);
		expect(moments[0].motion).toBe("still");
		expect(moments[0].quality).toBeGreaterThan(0.7);
	});

	test("a smooth pan is moving, not shaky", () => {
		const moments = findMoments(
			clip(4, (i) => ({ scene: A, ox: 20 + i * 2, oy: 30 })),
			4,
		);
		expect(moments).toHaveLength(1);
		expect(moments[0].motion).toBe("moving");
		expect(moments[0].shake).toBeLessThan(FOOTAGE_ANALYSIS.shakyAbove);
	});

	test("handheld wobble is shaky and scores lower than a steady shot", () => {
		const wobble = [0, 4, -3, 5, -4, 2, -5, 3, -2, 4, -4, 5, -3, 2, -5, 4];
		const shaky = findMoments(
			clip(4, (i) => ({
				scene: A,
				ox: 40 + wobble[i % wobble.length],
				oy: 30 + wobble[(i + 5) % wobble.length],
			})),
			4,
		);
		const steady = findMoments(
			clip(4, () => ({ scene: A, ox: 40, oy: 30 })),
			4,
		);
		expect(shaky[0].motion).toBe("shaky");
		expect(shaky[0].quality).toBeLessThan(steady[0].quality * 0.7);
	});

	test("a scene change splits the clip in two", () => {
		const moments = findMoments(
			clip(6, (i) => ({ scene: i * STEP < 3 ? A : B, ox: 40, oy: 30 })),
			6,
		);
		expect(moments).toHaveLength(2);
		expect(moments[0].endSec).toBeCloseTo(2.875, 3);
		expect(moments[1].startSec).toBeCloseTo(2.875, 3);
		expect(moments[1].endSec).toBe(6);
	});

	test("a blip shorter than a second doesn't make its own moment", () => {
		const moments = findMoments(
			clip(6, (i) => {
				const t = i * STEP;
				return { scene: t >= 2 && t < 2.5 ? B : A, ox: 40, oy: 30 };
			}),
			6,
		);
		for (const moment of moments) {
			expect(moment.endSec - moment.startSec).toBeGreaterThanOrEqual(
				FOOTAGE_ANALYSIS.minMomentSec,
			);
		}
		expect(moments[0].startSec).toBe(0);
		expect(moments.at(-1)?.endSec).toBe(6);
	});

	test("a blurry stretch scores lower than the sharp part", () => {
		const moments = findMoments(
			clip(6, (i) => ({
				scene: i * STEP < 3 ? A : B,
				ox: 40,
				oy: 30,
				blur: i * STEP < 3 ? 0 : 3,
			})),
			6,
		);
		expect(moments).toHaveLength(2);
		expect(moments[1].quality).toBeLessThan(moments[0].quality * 0.8);
	});
});
