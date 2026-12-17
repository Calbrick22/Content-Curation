import { describe, expect, test } from "bun:test";
import {
	decodeVector,
	encodeVector,
	parseTuningDay,
	previewEvery,
	rounded,
	TUNING_FORMAT,
	TUNING_FORMAT_VERSION,
} from "../tuning-format";

describe("tuning file helpers", () => {
	test("vectors survive the round trip as float32", () => {
		const vector = [0.1, -0.25, 3, 1e-4];
		const back = decodeVector(encodeVector(vector));
		expect(back).toHaveLength(4);
		for (const [i, value] of back.entries())
			expect(value).toBeCloseTo(vector[i], 6);
	});

	test("rounds numbers but keeps whole ones", () => {
		expect(rounded({ a: 0.123456, b: [1.99999, 7] }, 3)).toEqual({
			a: 0.123,
			b: [2, 7],
		});
	});

	test("about two previews a second, fewer on long days", () => {
		expect(previewEvery({ totalVideoSec: 60, framesPerSec: 4 })).toBe(2);
		// 20 minutes of footage would be 2400 previews at 2/s; cap at 720.
		const every = previewEvery({ totalVideoSec: 1200, framesPerSec: 4 });
		expect((1200 * 4) / every).toBeLessThanOrEqual(720);
	});

	test("refuses other files and other versions", () => {
		expect(() => parseTuningDay("{}")).toThrow("Not a Daily Cut tuning file");
		expect(() =>
			parseTuningDay(JSON.stringify({ kind: TUNING_FORMAT, version: 99 })),
		).toThrow("version 99");
		expect(
			parseTuningDay(
				JSON.stringify({ kind: TUNING_FORMAT, version: TUNING_FORMAT_VERSION }),
			).version,
		).toBe(TUNING_FORMAT_VERSION);
	});
});
