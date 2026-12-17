import { describe, expect, test } from "bun:test";
import { LOCAL_PLANNER } from "@/ai/config";
import { clip, standardContext, transcript } from "@/ai/__tests__/helpers";
import { errorsOnly, validateEditPlan, type PlanContext } from "@/ai/validate";
import { buildLocalPlan, transcriptSentences } from "../local-planner";
import {
	type ClipEmbeddings,
	fitSentences,
	normalize,
	smoothShares,
	softmax,
} from "../matching";

const OPTIONS = {
	logitScale: 100,
	unsureShare: LOCAL_PLANNER.unsureShare,
	unsureMargin: LOCAL_PLANNER.unsureMargin,
	dualSoftmax: false,
};

/** A unit vector mostly along `axis`, as an embedding model would give. */
function vec(axis: number, size = 4, strength = 1): number[] {
	return normalize(
		Array.from({ length: size }, (_, i) => (i === axis ? strength : 0.3)),
	);
}

/** Frames every second, all showing the same thing. */
function steadyClip(
	clipId: string,
	durationSec: number,
	axis: number,
): ClipEmbeddings {
	const frames = [];
	for (let t = 0; t < durationSec; t += 1) {
		frames.push({ timeSec: t, vector: vec(axis) });
	}
	return { clipId, durationSec, frames };
}

function planFor(
	context: PlanContext,
	clips: ClipEmbeddings[],
	sentenceAxes: number[],
) {
	const fits = fitSentences(
		sentenceAxes.map((axis) => vec(axis)),
		clips,
		OPTIONS,
	);
	const result = buildLocalPlan({ context, clips, fits });
	if (!result) throw new Error("no plan");
	return result;
}

/** The clip on screen in the middle of each sentence. */
function clipsAtSentences(
	context: PlanContext,
	plan: { shots: { vStartSec: number; vEndSec: number; clipId: string }[] },
) {
	return transcriptSentences(context).map((sentence) => {
		const middle = (sentence.start + sentence.end) / 2;
		return plan.shots.find(
			(shot) => shot.vStartSec <= middle && shot.vEndSec > middle,
		)?.clipId;
	});
}

describe("matching", () => {
	test("softmax sums to 1 and favours the largest", () => {
		const out = softmax([0.3, 0.2, 0.1], 100);
		expect(out.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
		expect(out[0]).toBeGreaterThan(0.99);
	});

	test("a clear match is sure, a tie is unsure", () => {
		const clips = [steadyClip("a", 4, 0), steadyClip("b", 4, 1)];
		const [clear, tie] = fitSentences(
			[vec(0), normalize([1, 1, 0.3, 0.3])],
			clips,
			OPTIONS,
		);
		expect(clear.fits[0].clipId).toBe("a");
		expect(clear.unsure).toBe(false);
		expect(tie.unsure).toBe(true);
	});

	test("an unsure sentence leans on its neighbours", () => {
		const clips = [steadyClip("a", 4, 0), steadyClip("b", 4, 1)];
		const fits = fitSentences(
			[vec(1), normalize([1, 1, 0.3, 0.3]), vec(1)],
			clips,
			OPTIONS,
		);
		const mixed = smoothShares(fits, LOCAL_PLANNER.neighbourWeight);
		expect(mixed[1].get("b")).toBeGreaterThan(mixed[1].get("a") ?? 1);
	});
});

describe("buildLocalPlan", () => {
	test("each sentence gets the clip that fits it, and the plan is valid", () => {
		const context = standardContext();
		const clips = [
			steadyClip("laptop", 8, 0),
			steadyClip("coffee", 5, 1),
			steadyClip("climb", 10, 2),
		];
		const { plan, notes } = planFor(context, clips, [0, 1, 2]);
		expect(clipsAtSentences(context, plan)).toEqual([
			"laptop",
			"coffee",
			"climb",
		]);
		expect(errorsOnly(validateEditPlan(plan, context))).toEqual([]);
		expect(notes.map((note) => note.unsure)).toEqual([false, false, false]);
		expect(plan.shots[0].vStartSec).toBe(0);
		expect(plan.shots.at(-1)?.vEndSec).toBeCloseTo(
			context.transcript.durationSec,
			3,
		);
	});

	test("it ignores the order clips were added in", () => {
		const context = standardContext();
		const clips = [
			steadyClip("climb", 10, 2),
			steadyClip("coffee", 5, 1),
			steadyClip("laptop", 8, 0),
		];
		const { plan } = planFor(
			{
				...context,
				catalog: [clip("climb", 10), clip("coffee", 5), clip("laptop", 8)],
			},
			clips,
			[0, 1, 2],
		);
		expect(clipsAtSentences(context, plan)).toEqual([
			"laptop",
			"coffee",
			"climb",
		]);
	});

	test("it takes the footage from the part of the clip that fits", () => {
		// One clip, two scenes: 0-4 s is the gym door, 4-10 s is the wall.
		const frames = [];
		for (let t = 0; t < 10; t += 1) {
			frames.push({ timeSec: t, vector: vec(t < 4 ? 0 : 1) });
		}
		const twoScenes: ClipEmbeddings = {
			clipId: "gym",
			durationSec: 10,
			frames,
		};
		const context: PlanContext = {
			transcript: transcript("On the wall now."),
			catalog: [clip("gym", 10), clip("other", 6)],
		};
		const { plan } = planFor(
			context,
			[twoScenes, steadyClip("other", 6, 3)],
			[1],
		);
		expect(plan.shots[0].clipId).toBe("gym");
		expect(plan.shots[0].sourceInSec).toBeGreaterThanOrEqual(3);
	});

	test("long sentences are split into several shots of fresh footage", () => {
		const text =
			"I spent the whole afternoon at the climbing wall working on the same purple problem again and again until my fingers gave up completely.";
		const context: PlanContext = {
			transcript: transcript(text),
			catalog: [clip("climb", 20), clip("coffee", 5)],
		};
		const { plan } = planFor(
			context,
			[steadyClip("climb", 20, 0), steadyClip("coffee", 5, 1)],
			[0],
		);
		expect(plan.shots.length).toBeGreaterThan(2);
		expect(new Set(plan.shots.map((shot) => shot.clipId))).toEqual(
			new Set(["climb"]),
		);
		// No footage shown twice.
		const sorted = [...plan.shots].sort(
			(a, b) => a.sourceInSec - b.sourceInSec,
		);
		for (let i = 1; i < sorted.length; i++) {
			expect(sorted[i].sourceInSec).toBeGreaterThanOrEqual(
				sorted[i - 1].sourceOutSec - 0.001,
			);
		}
		for (const shot of plan.shots) {
			const length = shot.vEndSec - shot.vStartSec;
			expect(length).toBeGreaterThanOrEqual(
				LOCAL_PLANNER.shotRangeSec[0] - 0.6,
			);
			expect(length).toBeLessThanOrEqual(LOCAL_PLANNER.shotRangeSec[1] + 0.001);
		}
		expect(errorsOnly(validateEditPlan(plan, context))).toEqual([]);
	});

	test("a very short sentence joins its neighbour", () => {
		const context: PlanContext = {
			transcript: transcript(
				"Coffee first. Wow. Then the climbing wall all evening.",
			),
			catalog: [clip("coffee", 6), clip("climb", 10)],
		};
		const { notes, plan } = planFor(
			context,
			[steadyClip("coffee", 6, 0), steadyClip("climb", 10, 1)],
			[0, 2, 1],
		);
		expect(notes).toHaveLength(2);
		expect(errorsOnly(validateEditPlan(plan, context))).toEqual([]);
	});

	test("returns null when there is nothing to plan with", () => {
		const context = standardContext();
		expect(buildLocalPlan({ context, clips: [], fits: [] })).toBeNull();
	});
});
