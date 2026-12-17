import { describe, expect, test } from "bun:test";
import {
	clip,
	plan,
	segment,
	shot,
	standardContext,
} from "@/ai/__tests__/helpers";
import { clipShownDuring, prematureReuseCount, scorePlan } from "./metrics";

describe("eval metrics", () => {
	test("the clip shown for a sentence is the one on screen longest", () => {
		const p = plan([shot(0, 1, "a"), shot(1, 3, "b"), shot(3, 4, "a")]);
		expect(clipShownDuring(p, { start: 0.5, end: 2.5 })).toBe("b");
		expect(clipShownDuring(p, { start: 5, end: 6 })).toBeNull();
	});

	test("reuse only counts while an unseen stretch long enough remained", () => {
		const catalog = [clip("a", 4), clip("b", 2)];
		// a 0-2 shown twice while b (2 s) is unseen: premature.
		expect(
			prematureReuseCount(plan([shot(0, 2, "a"), shot(2, 4, "a")]), catalog),
		).toBe(1);
		// Once everything has been shown, reuse is fine.
		expect(
			prematureReuseCount(
				plan([shot(0, 4, "a"), shot(4, 6, "b"), shot(6, 8, "a")]),
				catalog,
			),
		).toBe(0);
		// Face segments don't count as unseen footage worth using.
		const faces = [clip("a", 4), clip("b", 2, [segment(0, 2, { face: true })])];
		expect(
			prematureReuseCount(plan([shot(0, 4, "a"), shot(4, 6, "a")]), faces),
		).toBe(0);
	});

	test("scorePlan on a good plan", () => {
		const ctx = standardContext();
		const scores = scorePlan({
			plan: plan([
				shot(0, 1.75, "laptop"),
				shot(1.75, 4.15, "coffee"),
				shot(4.15, 6.1, "climb"),
			]),
			transcript: ctx.transcript,
			catalog: ctx.catalog,
			sentences: [
				{ text: "1", acceptable: ["laptop"] },
				{ text: "2", acceptable: ["coffee"] },
				{ text: "3", acceptable: ["laptop"] },
			],
			sentenceSpans: [
				{ start: 0, end: 1.5 },
				{ start: 2, end: 3.9 },
				{ start: 4.4, end: 5.9 },
			],
		});
		expect(scores.valid).toBe(true);
		expect(scores.matched).toBe(2);
		expect(scores.paced).toBe(3);
		expect(scores.prematureReuse).toBe(0);
	});
});
