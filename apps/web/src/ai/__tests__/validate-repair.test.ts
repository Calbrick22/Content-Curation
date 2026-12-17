import { describe, expect, test } from "bun:test";
import { repairEditPlan } from "../repair";
import { errorsOnly, isCoverageValid, validateEditPlan } from "../validate";
import { clip, plan, segment, shot, standardContext } from "./helpers";

const GOOD = () =>
	plan([
		shot(0, 1.75, "laptop"),
		shot(1.75, 4.15, "coffee"),
		shot(4.15, 6.1, "climb", 2),
	]);

const codes = (p: ReturnType<typeof GOOD>, ctx = standardContext()) =>
	validateEditPlan(p, ctx).map((i) => i.code);

describe("validateEditPlan", () => {
	test("a good plan has no issues", () => {
		expect(validateEditPlan(GOOD(), standardContext())).toEqual([]);
	});

	test("reports gaps, overlaps and uncovered start and end", () => {
		expect(
			codes(
				plan([
					shot(0, 1.5, "laptop"),
					shot(2, 4.15, "coffee"),
					shot(4.15, 6.1, "climb"),
				]),
			),
		).toContain("gap");
		expect(
			codes(
				plan([
					shot(0, 2, "laptop"),
					shot(1.75, 4.15, "coffee"),
					shot(4.15, 6.1, "climb"),
				]),
			),
		).toContain("overlap");
		expect(
			codes(
				plan([
					shot(0.5, 1.75, "laptop"),
					shot(1.75, 4.15, "coffee"),
					shot(4.15, 6.1, "climb"),
				]),
			),
		).toContain("start-gap");
		expect(
			codes(
				plan([
					shot(0, 1.75, "laptop"),
					shot(1.75, 4.15, "coffee"),
					shot(4.15, 5.5, "climb"),
				]),
			),
		).toContain("end-gap");
		expect(
			codes(
				plan([
					shot(0, 1.75, "laptop"),
					shot(1.75, 4.15, "coffee"),
					shot(4.15, 7, "climb"),
				]),
			),
		).toContain("past-end");
	});

	test("reports clips and footage that don't exist", () => {
		expect(
			codes(
				plan([
					shot(0, 1.75, "laptop"),
					shot(1.75, 4.15, "nope"),
					shot(4.15, 6.1, "climb"),
				]),
			),
		).toContain("unknown-clip");
		// coffee is 5 s long
		expect(
			codes(
				plan([
					shot(0, 1.75, "laptop"),
					shot(1.75, 4.15, "coffee", 4),
					shot(4.15, 6.1, "climb"),
				]),
			),
		).toContain("source-out-of-range");
		const mismatch = GOOD();
		mismatch.shots[1].sourceOutSec = 1;
		expect(codes(mismatch)).toContain("length-mismatch");
	});

	test("reports short shots as errors and long ones as warnings", () => {
		const short = plan([
			shot(0, 1.75, "laptop"),
			shot(1.75, 2.15, "coffee"),
			shot(2.15, 6.1, "climb"),
		]);
		expect(codes(short)).toContain("too-short");
		const ctx = standardContext();
		ctx.transcript.durationSec = 20;
		ctx.transcript.words = [];
		const long = plan([
			shot(0, 3, "laptop"),
			shot(3, 10, "climb"),
			shot(10, 13, "laptop", 3),
			shot(13, 20, "climb", 2),
		]);
		const issues = validateEditPlan(long, ctx);
		expect(issues.filter((i) => i.code === "too-long")).toHaveLength(2);
		expect(errorsOnly(issues)).toEqual([]);
	});

	test("warns about mid-word cuts, faces and poor footage without blocking", () => {
		const midWord = plan([
			shot(0, 2.5, "laptop"),
			shot(2.5, 4.15, "coffee"),
			shot(4.15, 6.1, "climb"),
		]);
		expect(codes(midWord)).toEqual(["mid-word-cut"]);

		const ctx = standardContext();
		ctx.catalog[1] = clip("coffee", 5, [
			segment(0, 2, { face: true }),
			segment(2, 5, { usability: "poor" }),
		]);
		const issues = validateEditPlan(
			plan([
				shot(0, 1.75, "laptop"),
				shot(1.75, 4.15, "coffee", 1),
				shot(4.15, 6.1, "climb"),
			]),
			ctx,
		);
		expect(issues.map((i) => i.code).sort()).toEqual([
			"face-visible",
			"poor-footage",
		]);
		expect(isCoverageValid(GOOD(), ctx)).toBe(true);
	});

	test("checks overlays and the title", () => {
		const p = GOOD();
		p.title = "one two three four five six seven";
		p.overlays = [
			{ atSec: 0, durationSec: 1, text: "First" },
			{ atSec: 1, durationSec: 1, text: "a b c d e f" },
			{ atSec: 5.5, durationSec: 2, text: "Late" },
			{ atSec: 2, durationSec: 1, text: "Four" },
		];
		const c = codes(p);
		expect(c).toContain("title-too-long");
		expect(c).toContain("too-many-overlays");
		expect(c).toContain("overlay-too-long");
		expect(c).toContain("overlay-out-of-range");
	});

	test("an empty plan is an error", () => {
		expect(codes(plan([]))).toEqual(["no-shots"]);
	});
});

describe("repairEditPlan", () => {
	test("leaves a good plan alone", () => {
		const result = repairEditPlan(GOOD(), standardContext());
		expect(result.major).toEqual([]);
		expect(result.repairs).toEqual([]);
		expect(result.plan).toEqual(GOOD());
	});

	test("closes small gaps and overlaps by moving the cut", () => {
		const ctx = standardContext();
		const gappy = plan([
			shot(0, 1.5, "laptop"),
			shot(1.75, 4.0, "coffee"),
			shot(4.15, 6.1, "climb"),
		]);
		const result = repairEditPlan(gappy, ctx);
		expect(result.major).toEqual([]);
		expect(result.repairs.filter((r) => r.startsWith("Closed"))).toHaveLength(
			2,
		);
		expect(validateEditPlan(result.plan, ctx)).toEqual([]);
		expect(result.plan.shots.map((s) => [s.vStartSec, s.vEndSec])).toEqual([
			[0, 1.75],
			[1.75, 4.15],
			[4.15, 6.1],
		]);

		const overlapping = plan([
			shot(0, 2.1, "laptop"),
			shot(1.75, 4.15, "coffee"),
			shot(4.15, 6.1, "climb"),
		]);
		const fixed = repairEditPlan(overlapping, ctx);
		expect(fixed.major).toEqual([]);
		expect(fixed.repairs[0]).toContain("overlap");
		expect(isCoverageValid(fixed.plan, ctx)).toBe(true);
	});

	test("big gaps are not small fixes", () => {
		const result = repairEditPlan(
			plan([shot(0, 1.75, "laptop"), shot(3.0, 6.1, "climb")]),
			standardContext(),
		);
		expect(result.major.join(" ")).toContain("gap");
	});

	test("stretches over silence at the start and end, up to a limit", () => {
		const ctx = standardContext();
		const quiet = plan([
			shot(1.0, 1.75, "laptop", 1),
			shot(1.75, 4.15, "coffee"),
			shot(4.15, 5.0, "climb"),
		]);
		const result = repairEditPlan(quiet, ctx);
		expect(result.major).toEqual([]);
		expect(result.plan.shots[0].vStartSec).toBe(0);
		// footage moves with the cut, so it stays in step
		expect(result.plan.shots[0].sourceInSec).toBe(0);
		expect(result.plan.shots[2].vEndSec).toBe(6.1);
		expect(isCoverageValid(result.plan, ctx)).toBe(true);

		const ctxLong = standardContext();
		ctxLong.transcript.durationSec = 12;
		const tooQuiet = repairEditPlan(GOOD(), ctxLong);
		expect(tooQuiet.major.join(" ")).toContain("Stretched the last shot");
	});

	test("moves mid-word cuts to the nearest gap between words", () => {
		const ctx = standardContext();
		// 2.5 is inside "coffee" (2.4-2.7); the nearest gap is 2.35.
		const result = repairEditPlan(
			plan([
				shot(0, 2.5, "laptop"),
				shot(2.5, 4.15, "coffee"),
				shot(4.15, 6.1, "climb"),
			]),
			ctx,
		);
		expect(result.major).toEqual([]);
		expect(result.plan.shots[1].vStartSec).toBeCloseTo(2.35, 5);
		expect(validateEditPlan(result.plan, ctx)).toEqual([]);
	});

	test("merges a too-short shot into its shorter neighbour", () => {
		const ctx = standardContext();
		const result = repairEditPlan(
			plan([
				shot(0, 1.75, "laptop"),
				shot(1.75, 2.35, "coffee"),
				shot(2.35, 4.15, "coffee", 1),
				shot(4.15, 6.1, "climb"),
			]),
			ctx,
		);
		expect(result.major).toEqual([]);
		expect(result.plan.shots).toHaveLength(3);
		expect(isCoverageValid(result.plan, ctx)).toBe(true);
	});

	test("a too-short shot goes to the neighbour whose clip has room", () => {
		const ctx = standardContext();
		ctx.catalog[0] = clip("laptop", 1.8); // can't absorb anything more
		const result = repairEditPlan(
			plan([
				shot(0, 1.75, "laptop"),
				shot(1.75, 2.35, "coffee"),
				shot(2.35, 4.15, "climb"),
				shot(4.15, 6.1, "climb", 3),
			]),
			ctx,
		);
		expect(result.major).toEqual([]);
		expect(result.plan.shots.map((s) => s.clipId)).toEqual([
			"laptop",
			"climb",
			"climb",
		]);
		expect(isCoverageValid(result.plan, ctx)).toBe(true);
	});

	test("when no neighbour has room, the short shot is lengthened instead", () => {
		const ctx = standardContext();
		ctx.catalog = [clip("laptop", 1.8), clip("coffee", 5), clip("climb", 4)];
		// coffee lasts 0.4 s; laptop can't take it and climb would need 4.35 s
		const result = repairEditPlan(
			plan([
				shot(0, 1.75, "laptop"),
				shot(1.75, 2.15, "coffee"),
				shot(2.15, 6.1, "climb"),
			]),
			ctx,
		);
		expect(result.major).toEqual([]);
		expect(result.repairs.join(" ")).toContain("Lengthened");
		expect(result.plan.shots).toHaveLength(3);
		expect(
			result.plan.shots[1].vEndSec - result.plan.shots[1].vStartSec,
		).toBeCloseTo(0.8, 5);
		expect(isCoverageValid(result.plan, ctx)).toBe(true);
	});

	test("a mid-word cut stays put if moving it would run past a clip's end", () => {
		const ctx = standardContext();
		ctx.catalog[0] = clip("laptop", 2.5);
		// 2.5 is inside "coffee"; the gap after it (2.75) would make laptop 2.75 s
		// and the gap before (2.35) is fine, so it moves there.
		let result = repairEditPlan(
			plan([
				shot(0, 2.5, "laptop"),
				shot(2.5, 4.15, "coffee"),
				shot(4.15, 6.1, "climb"),
			]),
			ctx,
		);
		expect(result.plan.shots[1].vStartSec).toBeCloseTo(2.35, 5);
		// With coffee only 1.7 s long, 2.35 would make it 1.8 s: no gap fits.
		ctx.catalog[1] = clip("coffee", 1.7);
		result = repairEditPlan(
			plan([
				shot(0, 2.5, "laptop"),
				shot(2.5, 4.15, "coffee"),
				shot(4.15, 6.1, "climb"),
			]),
			ctx,
		);
		expect(result.plan.shots[1].vStartSec).toBe(2.5);
		expect(result.repairs.join(" ")).toContain("mid-word");
		expect(isCoverageValid(result.plan, ctx)).toBe(true);
	});

	test("many too-short shots are not a small fix", () => {
		const ctx = standardContext();
		const choppy = plan(
			[0, 0.4, 0.8, 1.2, 1.75, 4.15].map((t, i, a) =>
				shot(t, a[i + 1] ?? 6.1, "laptop", 0),
			),
		);
		expect(repairEditPlan(choppy, ctx).major.join(" ")).toContain("Merged");
	});

	test("keeps footage inside the clip, keeping the shot's length", () => {
		const ctx = standardContext();
		// coffee is 5 s; 2.4 s from 4 s would run past the end
		const result = repairEditPlan(
			plan([
				shot(0, 1.75, "laptop"),
				shot(1.75, 4.15, "coffee", 4),
				shot(4.15, 6.1, "climb"),
			]),
			ctx,
		);
		expect(result.major).toEqual([]);
		const fixed = result.plan.shots[1];
		expect(fixed.sourceOutSec).toBeCloseTo(5, 5);
		expect(fixed.sourceOutSec - fixed.sourceInSec).toBeCloseTo(2.4, 5);
		expect(result.repairs.join(" ")).toContain("fits inside the clip");
	});

	test("unknown clips and shots longer than their clip are major", () => {
		const ctx = standardContext();
		expect(
			repairEditPlan(
				plan([
					shot(0, 1.75, "laptop"),
					shot(1.75, 4.15, "ghost"),
					shot(4.15, 6.1, "climb"),
				]),
				ctx,
			).major.join(" "),
		).toContain("ghost");
		ctx.catalog[0] = clip("laptop", 1);
		expect(repairEditPlan(GOOD(), ctx).major.join(" ")).toContain(
			"only 1.00 s long",
		);
	});

	test("handles shots out of order", () => {
		const ctx = standardContext();
		const shuffled = plan([
			shot(4.15, 6.1, "climb"),
			shot(0, 1.75, "laptop"),
			shot(1.75, 4.15, "coffee"),
		]);
		const result = repairEditPlan(shuffled, ctx);
		expect(result.major).toEqual([]);
		expect(result.plan.shots.map((s) => s.clipId)).toEqual([
			"laptop",
			"coffee",
			"climb",
		]);
	});

	test("trims overlays and the title", () => {
		const p = GOOD();
		p.title = "one two three four five six seven";
		p.overlays = [
			{ atSec: 0, durationSec: 1, text: "First" },
			{ atSec: 1, durationSec: 1, text: "a b c d e f" },
			{ atSec: 5.5, durationSec: 2, text: "Late" },
			{ atSec: 2, durationSec: 1, text: "Third" },
			{ atSec: 3, durationSec: 1, text: "Fourth" },
		];
		const ctx = standardContext();
		const result = repairEditPlan(p, ctx);
		expect(result.major).toEqual([]);
		expect(result.plan.title.split(" ")).toHaveLength(6);
		expect(result.plan.overlays.map((o) => o.text)).toEqual([
			"First",
			"Late",
			"Third",
		]);
		expect(
			result.plan.overlays[1].atSec + result.plan.overlays[1].durationSec,
		).toBeCloseTo(6.1, 5);
		expect(validateEditPlan(result.plan, ctx)).toEqual([]);
	});

	test("any plan it accepts is coverage-valid (random jitter)", () => {
		const ctx = standardContext();
		let seed = 7;
		const random = () => {
			seed = (seed * 16807) % 2147483647;
			return seed / 2147483647;
		};
		let accepted = 0;
		for (let run = 0; run < 300; run++) {
			const p = GOOD();
			for (const s of p.shots) {
				s.vStartSec += (random() - 0.5) * 0.8;
				s.vEndSec += (random() - 0.5) * 0.8;
				s.sourceInSec = Math.max(-0.5, s.sourceInSec + (random() - 0.5) * 6);
				s.sourceOutSec = s.sourceInSec + (s.vEndSec - s.vStartSec);
			}
			const result = repairEditPlan(p, ctx);
			if (result.major.length === 0) {
				accepted++;
				expect(errorsOnly(validateEditPlan(result.plan, ctx))).toEqual([]);
			}
		}
		expect(accepted).toBeGreaterThan(200);
	});
});
