import { describe, expect, test } from "bun:test";
import { groupWordsIntoSegments, tidyWordTimings } from "../words";

const word = (text: string, start: number, end: number) => ({
	text,
	start,
	end,
});

describe("tidyWordTimings", () => {
	test("pulls a stretched first word's start up to its likely onset", () => {
		const [first] = tidyWordTimings({ words: [word(" Day", 0, 1.38)] });
		expect(first.text).toBe("Day");
		expect(first.start).toBeCloseTo(0.78);
		expect(first.end).toBe(1.38);
	});

	test("keeps normal words unchanged and trims whitespace", () => {
		const words = tidyWordTimings({
			words: [word(" This", 2.4, 3.14), word(" morning", 3.14, 3.48)],
		});
		expect(words).toEqual([word("This", 2.4, 3.14), word("morning", 3.14, 3.48)]);
	});

	test("drops empty words and repairs missing or reversed times", () => {
		const words = tidyWordTimings({
			words: [
				word("a", 1, 1.2),
				word("  ", 1.2, 1.3),
				word("b", Number.NaN, 1.5),
				word("c", 2, 1.9),
			],
		});
		expect(words).toEqual([word("a", 1, 1.2), word("b", 1.2, 1.5), word("c", 2, 2)]);
	});

	test("never lets a word start before the previous one ends", () => {
		const words = tidyWordTimings({
			words: [word("one", 1, 1.5), word("two", 1.4, 1.8)],
		});
		expect(words[1].start).toBe(1.5);
	});
});

describe("groupWordsIntoSegments", () => {
	test("splits on sentence ends", () => {
		const segments = groupWordsIntoSegments({
			words: [
				word("Day", 1, 1.3),
				word("12.", 1.3, 1.8),
				word("This", 2.4, 2.6),
				word("morning", 2.6, 3),
			],
		});
		expect(segments).toEqual([
			{ text: "Day 12.", start: 1, end: 1.8 },
			{ text: "This morning", start: 2.4, end: 3 },
		]);
	});

	test("splits on long pauses", () => {
		const segments = groupWordsIntoSegments({
			words: [word("so", 0, 0.2), word("anyway", 1.2, 1.6)],
		});
		expect(segments.map((s) => s.text)).toEqual(["so", "anyway"]);
	});

	test("caps segment length", () => {
		const words = Array.from({ length: 50 }, (_, i) =>
			word(`w${i}`, i * 0.3, i * 0.3 + 0.25),
		);
		const segments = groupWordsIntoSegments({ words });
		expect(segments.map((s) => s.text.split(" ").length)).toEqual([22, 22, 6]);
	});

	test("handles no words", () => {
		expect(groupWordsIntoSegments({ words: [] })).toEqual([]);
	});
});
