import { describe, expect, test } from "bun:test";
import type { MatchType, Shot } from "@/ai/schemas";
import { footageTip, matchSummary, storyboard } from "../draft-summary";

function shot(
	vStartSec: number,
	vEndSec: number,
	clipId: string,
	matchType: MatchType,
): Shot {
	return {
		vStartSec,
		vEndSec,
		clipId,
		sourceInSec: 0,
		sourceOutSec: vEndSec - vStartSec,
		matchType,
		reason: "",
	};
}

describe("draft summary", () => {
	test("flowing shots side by side read as one row", () => {
		const rows = storyboard([
			shot(0, 3, "a", "filler"),
			shot(3, 7, "b", "filler"),
			shot(7, 9, "c", "literal"),
			shot(9, 12, "a", "filler"),
		]);
		expect(rows).toEqual([
			{ kind: "flow", startSec: 0, endSec: 7, clipIds: ["a", "b"] },
			{ kind: "match", startSec: 7, endSec: 9, clipId: "c" },
			{ kind: "flow", startSec: 9, endSec: 12, clipIds: ["a"] },
		]);
	});

	test("the match line counts sentences without alarm", () => {
		expect(matchSummary([])).toBeNull();
		expect(
			matchSummary([
				{ text: "x", unsure: false },
				{ text: "y", unsure: false },
			]),
		).toBe("Every sentence has a clip that fits it.");
		expect(
			matchSummary([
				{ text: "x", unsure: true },
				{ text: "y", unsure: false },
				{ text: "z", unsure: true },
			]),
		).toMatch(/^1 of 3 sentences have a clip that fits\. The rest flow/);
		expect(matchSummary([{ text: "x", unsure: true }])).toMatch(
			/^No clip clearly shows/,
		);
	});

	test("a tip when the footage is short of the voiceover", () => {
		const few = [
			{ type: "video", durationSec: 4 },
			{ type: "video", durationSec: 9 },
			{ type: "image" },
		];
		expect(footageTip({ clips: few, voiceoverSec: 30 })).toMatch(
			/about 16 s of footage for a 30 s voiceover, so some of it plays twice/,
		);
		expect(footageTip({ clips: few, voiceoverSec: 15 })).toMatch(
			/little to choose from/,
		);
		expect(footageTip({ clips: few, voiceoverSec: 10 })).toBeNull();
	});
});
