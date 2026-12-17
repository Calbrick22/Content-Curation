import { describe, expect, test } from "bun:test";
import { currentStreak, longestStreak } from "../history";
import type { DayRecord } from "../types";

function day(date: string, recorded = true): DayRecord {
	return {
		projectId: date,
		date,
		dayNumber: 1,
		voiceover: recorded
			? {
					assetId: "v",
					mimeType: "audio/mp4",
					durationSec: 30,
					recordedAt: date,
				}
			: null,
		transcript: null,
		createdAt: date,
		updatedAt: date,
	};
}

describe("streaks", () => {
	const days = [
		day("2026-12-10"),
		day("2026-12-11"),
		day("2026-12-14"),
		day("2026-12-15"),
		day("2026-12-16"),
	];

	test("counts back from today, or from yesterday until today is done", () => {
		expect(currentStreak({ days, today: "2026-12-16" })).toBe(3);
		expect(currentStreak({ days, today: "2026-12-17" })).toBe(3);
		expect(currentStreak({ days, today: "2026-12-18" })).toBe(0);
	});

	test("a day without a recording doesn't count", () => {
		expect(
			currentStreak({
				days: [...days, day("2026-12-17", false)],
				today: "2026-12-17",
			}),
		).toBe(3);
	});

	test("crosses month and year ends", () => {
		const run = [day("2026-12-30"), day("2026-12-31"), day("2027-01-01")];
		expect(currentStreak({ days: run, today: "2027-01-01" })).toBe(3);
		expect(longestStreak([...run, day("2026-11-30"), day("2026-12-01")])).toBe(
			3,
		);
	});

	test("longest streak", () => {
		expect(longestStreak(days)).toBe(3);
		expect(longestStreak([])).toBe(0);
	});
});
