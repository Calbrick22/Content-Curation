import { describe, expect, test } from "bun:test";
import { frameTimes, scaledSize } from "../frames";

describe("frameTimes", () => {
	test("first and last frame plus one about every 1.75 s, capped at 12", () => {
		expect(frameTimes(3.5)).toEqual([0, 1.7, 3.4]);
		const ten = frameTimes(10);
		expect(ten[0]).toBe(0);
		expect(ten.at(-1)).toBeCloseTo(9.9, 3);
		expect(ten).toHaveLength(7);
		for (let i = 1; i < ten.length; i++)
			expect(ten[i] - ten[i - 1]).toBeLessThanOrEqual(2);
		expect(frameTimes(60)).toHaveLength(12);
	});
	test("very short and broken durations", () => {
		expect(frameTimes(0.15)).toEqual([0]);
		expect(frameTimes(0.5)).toHaveLength(2);
		expect(frameTimes(Number.NaN)).toEqual([0]);
	});
});

describe("scaledSize", () => {
	test("long edge at most 768 px, never upscaled", () => {
		expect(scaledSize(1080, 1920)).toEqual({ width: 432, height: 768 });
		expect(scaledSize(3840, 2160)).toEqual({ width: 768, height: 432 });
		expect(scaledSize(400, 300)).toEqual({ width: 400, height: 300 });
	});
});
