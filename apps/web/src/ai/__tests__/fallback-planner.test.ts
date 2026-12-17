import { describe, expect, test } from "bun:test";
import { faceSecondsIn, isMidWord } from "../cuts";
import { buildFallbackPlan } from "../fallback";
import { planEdit, type CallPlanner } from "../planner";
import type { EditPlanOutput } from "../schemas";
import { errorsOnly, validateEditPlan, type PlanContext } from "../validate";
import {
	clip,
	plan,
	segment,
	shot,
	standardContext,
	transcript,
} from "./helpers";

const LONG_TEXT = Array.from(
	{ length: 12 },
	(_, i) => `This is sentence number ${i + 1} about my day.`,
).join(" ");

function expectValid(p: EditPlanOutput, ctx: PlanContext) {
	expect(errorsOnly(validateEditPlan(p, ctx))).toEqual([]);
}

describe("buildFallbackPlan", () => {
	test("covers the voiceover, cuts between words, cycles clips in order", () => {
		const ctx: PlanContext = {
			transcript: transcript(LONG_TEXT, { startSec: 1.2, tailSec: 1.5 }),
			catalog: [clip("a", 6), clip("b", 6), clip("c", 6)],
		};
		const p = buildFallbackPlan(ctx);
		expectValid(p, ctx);
		expect(p.shots.slice(0, 4).map((s) => s.clipId)).toEqual([
			"a",
			"b",
			"c",
			"a",
		]);
		for (const s of p.shots.slice(1))
			expect(isMidWord(ctx.transcript.words, s.vStartSec)).toBe(false);
		for (const s of p.shots) {
			const length = s.vEndSec - s.vStartSec;
			expect(length).toBeGreaterThanOrEqual(0.8);
			expect(length).toBeLessThanOrEqual(3.5 + 0.02);
		}
		// "a" is shown again from where it left off, not from the start
		const aShots = p.shots.filter((s) => s.clipId === "a");
		expect(aShots[1].sourceInSec).toBeCloseTo(aShots[0].sourceOutSec, 3);
	});

	test("avoids face and poor segments while there is other footage", () => {
		const ctx: PlanContext = {
			transcript: transcript(LONG_TEXT),
			catalog: [
				clip("a", 9, [
					segment(0, 3, { face: true }),
					segment(3, 6),
					segment(6, 9, { usability: "poor" }),
				]),
				clip("b", 4),
			],
		};
		const p = buildFallbackPlan(ctx);
		expectValid(p, ctx);
		for (const s of p.shots.filter((x) => x.clipId === "a")) {
			expect(faceSecondsIn(ctx.catalog[0], s.sourceInSec, s.sourceOutSec)).toBe(
				0,
			);
		}
	});

	test("a single short clip under a long voiceover", () => {
		const ctx: PlanContext = {
			transcript: transcript(LONG_TEXT),
			catalog: [clip("only", 2)],
		};
		const p = buildFallbackPlan(ctx);
		expectValid(p, ctx);
		expect(p.shots.every((s) => s.clipId === "only")).toBe(true);
		expect(
			Math.max(...p.shots.map((s) => s.vEndSec - s.vStartSec)),
		).toBeLessThanOrEqual(2.001);
	});

	test("voiceover longer than all the footage", () => {
		const ctx: PlanContext = {
			transcript: transcript(LONG_TEXT),
			catalog: [clip("a", 3), clip("b", 4)],
		};
		expect(ctx.transcript.durationSec).toBeGreaterThan(7 * 3);
		expectValid(buildFallbackPlan(ctx), ctx);
	});

	test("one sentence, and pure silence", () => {
		const one: PlanContext = {
			transcript: transcript("Short and sweet today."),
			catalog: [clip("a", 5), clip("b", 5)],
		};
		expectValid(buildFallbackPlan(one), one);

		const silent: PlanContext = {
			transcript: { durationSec: 7, words: [] },
			catalog: [clip("a", 5)],
		};
		expectValid(buildFallbackPlan(silent), silent);
	});

	test("no clips gives an empty plan rather than throwing", () => {
		expect(
			buildFallbackPlan({ transcript: transcript("Hi."), catalog: [] }).shots,
		).toEqual([]);
	});
});

describe("planEdit", () => {
	const GOOD = () =>
		plan([
			shot(0, 1.75, "laptop"),
			shot(1.75, 4.15, "coffee"),
			shot(4.15, 6.1, "climb"),
		]);
	const BAD = () => plan([shot(0, 1.75, "laptop"), shot(4.15, 6.1, "ghost")]);

	function scripted(...answers: Array<EditPlanOutput | string>) {
		const calls: Parameters<CallPlanner>[0][] = [];
		const callPlanner: CallPlanner = async (input) => {
			calls.push(input);
			const answer = answers[calls.length - 1];
			return typeof answer === "string"
				? { ok: false, reason: answer }
				: { ok: true, output: answer };
		};
		return { calls, callPlanner };
	}

	test("uses the model's plan when it is good", async () => {
		const { calls, callPlanner } = scripted(GOOD());
		const result = await planEdit({
			context: standardContext(),
			callPlanner,
			promptVersion: "v-test",
		});
		expect(result.origin).toBe("model");
		expect(result.attempts).toBe(1);
		expect(result.promptVersion).toBe("v-test");
		expect(calls).toHaveLength(1);
		expect(calls[0].previous).toBeNull();
	});

	test("retries once with the problems, then uses the fixed plan", async () => {
		const { calls, callPlanner } = scripted(BAD(), GOOD());
		const result = await planEdit({
			context: standardContext(),
			callPlanner,
			promptVersion: "v",
		});
		expect(result.origin).toBe("model");
		expect(result.attempts).toBe(2);
		expect(calls[1].previous?.output).toEqual(BAD());
		const problems = calls[1].previous?.problems.join("\n") ?? "";
		expect(problems).toContain("ghost");
		expect(problems).toContain("Gap");
	});

	test("falls back after two bad plans, and after refusals", async () => {
		for (const answers of [
			[BAD(), BAD()],
			["The model declined (refusal).", "The model declined (refusal)."],
		] as const) {
			const { calls, callPlanner } = scripted(...answers);
			const ctx = standardContext();
			const result = await planEdit({
				context: ctx,
				callPlanner,
				promptVersion: "v",
			});
			expect(calls).toHaveLength(2);
			expect(result.origin).toBe("fallback");
			expect(result.rejectedBecause.length).toBeGreaterThan(0);
			expectValid(result, ctx);
		}
	});

	test("small fixes don't trigger a retry", async () => {
		const nearlyGood = plan([
			shot(0, 1.6, "laptop"),
			shot(1.8, 4.15, "coffee"),
			shot(4.15, 6.0, "climb"),
		]);
		const { calls, callPlanner } = scripted(nearlyGood);
		const ctx = standardContext();
		const result = await planEdit({
			context: ctx,
			callPlanner,
			promptVersion: "v",
		});
		expect(calls).toHaveLength(1);
		expect(result.repairs.length).toBeGreaterThan(0);
		expectValid(result, ctx);
	});
});
