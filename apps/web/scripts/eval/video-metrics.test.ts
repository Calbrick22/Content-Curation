import { describe, expect, test } from "bun:test";
import type { Moment } from "@/ai/footage/analysis";
import {
	type ClipFootage,
	type CutShot,
	draftAgreement,
	scoreVideo,
} from "./video-metrics";

function moment(over: Partial<Moment> & { startSec: number; endSec: number }) {
	return {
		quality: 1,
		motion: "still",
		sharpness: 0.1,
		brightness: 0.5,
		shake: 0,
		...over,
	} as Moment;
}

function shot(
	clipId: string,
	startSec: number,
	endSec: number,
	sourceInSec = 0,
): CutShot {
	return {
		clipId,
		startSec,
		endSec,
		sourceInSec,
		sourceOutSec: sourceInSec + (endSec - startSec),
	};
}

const clips: ClipFootage[] = [
	{
		id: "a",
		type: "video",
		moments: [
			moment({ startSec: 0, endSec: 5 }),
			moment({
				startSec: 5,
				endSec: 10,
				quality: 0.2,
				motion: "shaky",
				brightness: 0.1,
			}),
		],
	},
	{ id: "b", type: "video", moments: [moment({ startSec: 0, endSec: 10 })] },
	{ id: "p", type: "image", moments: [moment({ startSec: 0, endSec: 30 })] },
];

describe("scoreVideo", () => {
	test("weighs quality by time on screen", () => {
		const scores = scoreVideo({
			shots: [shot("a", 0, 4, 4), shot("b", 4, 8)],
			clips,
		});
		// a: 1 s at quality 1, 3 s at 0.2; b: 4 s at 1.
		expect(scores.quality).toBeCloseTo((1 + 0.6 + 4) / 8, 5);
		expect(scores.lowQualitySec).toBeCloseTo(3, 5);
		expect(scores.shakySec).toBeCloseTo(3, 5);
		expect(scores.sceneCutsInShots).toBe(1);
		expect(scores.stutters).toBe(0);
	});

	test("finds replays and jump cuts", () => {
		const replay = scoreVideo({
			shots: [shot("b", 0, 3, 0), shot("a", 3, 6), shot("b", 6, 9, 1)],
			clips,
		});
		expect(replay.replays).toBe(1);
		const jump = scoreVideo({
			shots: [shot("b", 0, 3, 0), shot("b", 3, 6, 3.5)],
			clips,
		});
		expect(jump.jumpCuts).toBe(1);
		// Carrying straight on is not a jump.
		const carry = scoreVideo({
			shots: [shot("b", 0, 3, 0), shot("b", 3, 6, 3)],
			clips,
		});
		expect(carry.stutters).toBe(0);
	});

	test("a photo shown again soon is a replay", () => {
		const scores = scoreVideo({
			shots: [shot("p", 0, 3), shot("b", 3, 6), shot("p", 6, 9)],
			clips,
		});
		expect(scores.replays).toBe(1);
		expect(scores.quality).toBeCloseTo(1, 5);
	});

	test("shot lengths and brightness at cuts", () => {
		const scores = scoreVideo({
			shots: [shot("a", 0, 1, 6), shot("b", 1, 8)],
			clips,
		});
		expect(scores.shortShots).toBe(1);
		expect(scores.longShots).toBe(1);
		expect(scores.brightnessJump).toBeCloseTo(0.4, 5);
		expect(scores.clipsUsed).toBe(2);
		expect(scores.clipsTotal).toBe(3);
	});
});

test("draftAgreement measures what survived editing", () => {
	const draft = [shot("a", 0, 5), shot("b", 5, 10)];
	const final = [shot("a", 0, 4), shot("p", 4, 10)];
	const agreement = draftAgreement(draft, final);
	expect(agreement.sameClipShare).toBeCloseTo(0.4, 5);
});
