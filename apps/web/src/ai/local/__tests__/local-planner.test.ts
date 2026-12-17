import { describe, expect, test } from "bun:test";
import { LOCAL_PLANNER } from "@/ai/config";
import { clip, standardContext, transcript } from "@/ai/__tests__/helpers";
import { errorsOnly, validateEditPlan, type PlanContext } from "@/ai/validate";
import { isMidWord, sortedWords } from "@/ai/cuts";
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

	test("one clip that fits a long sentence plays on, then skips ahead", () => {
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
		expect(plan.shots.length).toBeGreaterThanOrEqual(2);
		expect(new Set(plan.shots.map((shot) => shot.clipId))).toEqual(
			new Set(["climb"]),
		);
		// No footage shown twice, and each cut moves on in time.
		for (let i = 1; i < plan.shots.length; i++) {
			expect(plan.shots[i].sourceInSec).toBeGreaterThan(
				plan.shots[i - 1].sourceOutSec + 0.5,
			);
		}
		for (const shot of plan.shots) {
			expect(shot.vEndSec - shot.vStartSec).toBeLessThanOrEqual(
				LOCAL_PLANNER.maxRunSec + 0.001,
			);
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

	describe("when nothing clearly fits", () => {
		// Like a first real test: a long talky sentence, few clips, one long.
		const text =
			"So today I had an idea whilst I was out running. The concept is simple. Use AI to take the boring monotonous parts of online content creation, and use AI to automate it, and to help document my journey through my career in AI, my hobbies and a bit of personal growth as well.";
		const context: PlanContext = {
			transcript: transcript(text),
			catalog: [
				clip("a", 4),
				clip("long", 25),
				clip("b", 6),
				clip("c", 5),
				clip("d", 3),
			],
		};
		const clips = [
			steadyClip("a", 4, 0),
			steadyClip("long", 25, 1),
			steadyClip("b", 6, 2),
			steadyClip("c", 5, 3),
			steadyClip("d", 3, 0),
		];
		// Every sentence sits halfway between everything: no clear match.
		const vague = normalize([1, 1, 1, 1]);
		const fits = fitSentences([vague, vague, vague], clips, OPTIONS);
		const result = buildLocalPlan({ context, clips, fits });
		if (!result) throw new Error("no plan");
		const { plan, notes } = result;

		test("the sentences are unsure and the plan is valid", () => {
			expect(notes.every((note) => note.unsure)).toBe(true);
			expect(errorsOnly(validateEditPlan(plan, context))).toEqual([]);
		});

		test("no clip comes straight back after itself", () => {
			for (let i = 1; i < plan.shots.length; i++) {
				expect(plan.shots[i].clipId).not.toBe(plan.shots[i - 1].clipId);
			}
		});

		test("no A-B-A back and forth", () => {
			for (let i = 2; i < plan.shots.length; i++) {
				expect(plan.shots[i].clipId).not.toBe(plan.shots[i - 2].clipId);
			}
		});

		test("shots are longer than when a clip clearly fits", () => {
			const lengths = plan.shots.map((s) => s.vEndSec - s.vStartSec);
			const average = lengths.reduce((a, b) => a + b, 0) / lengths.length;
			expect(average).toBeGreaterThanOrEqual(2.5);
			// The last shot can be a short tail; the rest hold for a while.
			for (const length of lengths.slice(0, -1)) {
				expect(length).toBeGreaterThanOrEqual(
					LOCAL_PLANNER.flow.shotRangeSec[0] - 0.6,
				);
			}
		});

		test("every clip is used before any footage repeats", () => {
			const used = new Set<string>();
			for (const shot of plan.shots) {
				used.add(shot.clipId);
				if (used.size === clips.length) break;
			}
			expect(used.size).toBe(clips.length);
			const shown = new Map<string, [number, number][]>();
			for (const shot of plan.shots) {
				const seen = shown.get(shot.clipId) ?? [];
				const repeats = seen.some(
					([from, to]) =>
						shot.sourceInSec < to - 0.01 && shot.sourceOutSec > from + 0.01,
				);
				if (repeats) {
					// Only once a clip has nothing unseen left.
					const total = seen.reduce((sum, [f, t]) => sum + (t - f), 0);
					const duration = clips.find((c) => c.clipId === shot.clipId)
						?.durationSec as number;
					expect(duration - total).toBeLessThan(
						shot.sourceOutSec - shot.sourceInSec,
					);
				}
				seen.push([shot.sourceInSec, shot.sourceOutSec]);
				shown.set(shot.clipId, seen);
			}
		});

		test("cuts fall between words", () => {
			const words = sortedWords(context.transcript.words);
			for (const shot of plan.shots.slice(1)) {
				expect(isMidWord(words, shot.vStartSec)).toBe(false);
			}
		});
	});

	test("a cut moves to a nearby sentence end rather than a word gap", () => {
		// Two sentences, the first ending about 3.5 s in; ideal cuts are at 4 s.
		const context: PlanContext = {
			transcript: transcript(
				"I went out for a long run by the river. Then I came home and sat down to write it all up properly tonight.",
			),
			catalog: [clip("a", 8), clip("b", 8), clip("c", 8)],
		};
		const clips = [
			steadyClip("a", 8, 0),
			steadyClip("b", 8, 1),
			steadyClip("c", 8, 2),
		];
		const vague = normalize([1, 1, 1, 1]);
		const fits = fitSentences([vague, vague], clips, OPTIONS);
		const result = buildLocalPlan({ context, clips, fits });
		if (!result) throw new Error("no plan");
		const words = sortedWords(context.transcript.words);
		const sentenceEnd = words.find((w) => w.text === "river.") as {
			end: number;
		};
		expect(
			result.plan.shots.some(
				(shot) => Math.abs(shot.vStartSec - (sentenceEnd.end + 0.25)) < 0.01,
			),
		).toBe(true);
	});
});
