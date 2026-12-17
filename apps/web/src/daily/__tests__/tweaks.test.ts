import { describe, expect, test } from "bun:test";
import {
	buildDraftTracks,
	type DraftClipSource,
	frameTicks,
} from "@/ai/apply-plan";
import type { EditPlan } from "@/ai/schemas";
import type { SubtitleCue } from "@/subtitles/types";
import type {
	ImageElement,
	SceneTracks,
	TextElement,
	VideoElement,
} from "@/timeline";
import { DEFAULTS } from "@/timeline/defaults";
import { mediaTimeFromSeconds, mediaTimeToSeconds } from "@/wasm";
import { nudgeCut, setTextContent, swapShotClip, textOf } from "../tweaks";

const CANVAS = { width: 1080, height: 1920 };

function fakeText({ caption }: { caption: SubtitleCue }) {
	return {
		...DEFAULTS.text.element,
		startTime: mediaTimeFromSeconds({ seconds: caption.startTime }),
		duration: mediaTimeFromSeconds({ seconds: caption.duration }),
		params: {
			...DEFAULTS.text.element.params,
			content: caption.text.replace("long words", "long\nwords"),
			"transform.positionY": 123,
		},
	};
}

const CLIPS: DraftClipSource[] = [
	{
		id: "a",
		name: "a.mov",
		type: "video",
		durationSec: 10,
		width: 1080,
		height: 1920,
	},
	{
		id: "b",
		name: "b.mov",
		type: "video",
		durationSec: 3,
		width: 1920,
		height: 1080,
	},
	{
		id: "short",
		name: "short.mov",
		type: "video",
		durationSec: 1,
		width: 1080,
		height: 1920,
	},
	{ id: "pic", name: "pic.jpg", type: "image", width: 1000, height: 1000 },
];

function tracks(): SceneTracks {
	const plan: EditPlan = {
		promptVersion: "t",
		origin: "on-device",
		attempts: 0,
		repairs: [],
		rejectedBecause: [],
		title: "A day",
		overlays: [],
		shots: [
			{
				vStartSec: 0,
				vEndSec: 2,
				clipId: "a",
				sourceInSec: 1,
				sourceOutSec: 3,
				matchType: "literal",
				reason: "",
			},
			{
				vStartSec: 2,
				vEndSec: 4,
				clipId: "b",
				sourceInSec: 0.5,
				sourceOutSec: 2.5,
				matchType: "literal",
				reason: "",
			},
			{
				vStartSec: 4,
				vEndSec: 6,
				clipId: "pic",
				sourceInSec: 0,
				sourceOutSec: 2,
				matchType: "literal",
				reason: "",
			},
		],
	};
	return buildDraftTracks({
		input: {
			plan,
			clips: CLIPS,
			voiceover: { id: "v", name: "v.m4a", durationSec: 6 },
			words: [
				{ text: "Some", start: 0.2, end: 0.5 },
				{ text: "words.", start: 0.6, end: 1 },
			],
			dayLabel: "Day 4",
			canvasSize: CANVAS,
		},
		mainTrack: { id: "main", name: "Main" },
		buildText: fakeText,
	});
}

const sec = (time: number) => mediaTimeToSeconds({ time: time as never });

function ok(result: ReturnType<typeof nudgeCut>): SceneTracks {
	if ("error" in result) throw new Error(result.error);
	return result.tracks;
}

describe("swapShotClip", () => {
	test("keeps the shot's place, length and id, and refits the new clip", () => {
		const before = tracks();
		const target = before.main.elements[0];
		const after = ok(
			swapShotClip({
				tracks: before,
				elementId: target.id,
				clip: CLIPS[1],
				canvasSize: CANVAS,
			}),
		);
		const swapped = after.main.elements[0] as VideoElement;
		expect(swapped.id).toBe(target.id);
		expect(swapped.mediaId).toBe("b");
		expect(swapped.startTime).toBe(target.startTime);
		expect(swapped.duration).toBe(target.duration);
		// Was playing from 1 s; b is 3 s long so a 2 s shot can start at most at 1 s.
		expect(sec(swapped.trimStart)).toBeCloseTo(1, 5);
		expect(swapped.trimStart + swapped.duration + swapped.trimEnd).toBe(
			swapped.sourceDuration as number,
		);
		expect(swapped.params.muted).toBe(true);
		expect(swapped.params["transform.scaleX"]).toBeGreaterThan(3);
		expect(after.main.elements[1]).toBe(before.main.elements[1]);
	});

	test("can swap to a photo and back", () => {
		const before = tracks();
		const id = before.main.elements[1].id;
		const photo = ok(
			swapShotClip({
				tracks: before,
				elementId: id,
				clip: CLIPS[3],
				canvasSize: CANVAS,
			}),
		);
		expect(photo.main.elements[1].type).toBe("image");
		const back = ok(
			swapShotClip({
				tracks: photo,
				elementId: id,
				clip: CLIPS[0],
				canvasSize: CANVAS,
			}),
		);
		expect(back.main.elements[1].type).toBe("video");
	});

	test("refuses a clip shorter than the shot", () => {
		const before = tracks();
		const result = swapShotClip({
			tracks: before,
			elementId: before.main.elements[0].id,
			clip: CLIPS[2],
			canvasSize: CANVAS,
		});
		expect("error" in result && result.error).toContain(
			"shorter than this shot",
		);
	});
});

describe("nudgeCut", () => {
	test("moves the cut by whole frames and keeps both shots on their footage", () => {
		const before = tracks();
		const after = ok(nudgeCut({ tracks: before, index: 0, deltaSec: 0.1 }));
		const [left, right] = after.main.elements as VideoElement[];
		expect(left.duration as number).toBe(
			before.main.elements[0].duration + frameTicks(3),
		);
		expect(right.startTime as number).toBe(left.startTime + left.duration);
		expect(sec(right.trimStart)).toBeCloseTo(0.6, 5);
		expect(right.startTime + right.duration).toBe(
			before.main.elements[1].startTime + before.main.elements[1].duration,
		);
		for (const shot of [left, right]) {
			expect(shot.trimStart + shot.duration + shot.trimEnd).toBe(
				shot.sourceDuration as number,
			);
		}
		const back = ok(nudgeCut({ tracks: after, index: 0, deltaSec: -0.1 }));
		expect(
			back.main.elements.map((s) => [s.startTime, s.duration, s.trimStart]),
		).toEqual(
			before.main.elements.map((s) => [s.startTime, s.duration, s.trimStart]),
		);
	});

	test("stops at the edge of the footage", () => {
		// b starts 0.5 s in, so the cut can't move more than 0.5 s earlier.
		expect(
			"error" in nudgeCut({ tracks: tracks(), index: 0, deltaSec: -0.5 }),
		).toBe(false);
		const result = nudgeCut({ tracks: tracks(), index: 0, deltaSec: -0.6 });
		expect("error" in result && result.error).toContain("no earlier footage");
	});

	test("won't make a shot shorter than half a second", () => {
		const result = nudgeCut({ tracks: tracks(), index: 1, deltaSec: 1.6 });
		expect("error" in result && result.error).toContain("half a second");
	});

	test("photos can stretch either way", () => {
		const before = tracks();
		const after = ok(nudgeCut({ tracks: before, index: 1, deltaSec: -1 }));
		const photo = after.main.elements[2] as ImageElement;
		expect(sec(photo.startTime)).toBeCloseTo(3, 5);
		expect(sec(photo.duration)).toBeCloseTo(3, 5);
	});

	test("there's no cut after the last shot", () => {
		expect(
			"error" in nudgeCut({ tracks: tracks(), index: 2, deltaSec: 0.1 }),
		).toBe(true);
	});
});

describe("setTextContent", () => {
	test("rewrites a caption, keeping its timing and id", () => {
		const before = tracks();
		const caption = before.overlay[0].elements[0] as TextElement;
		const after = ok(
			setTextContent({
				tracks: before,
				elementId: caption.id,
				text: "  some  long words ",
				buildText: fakeText,
				canvasSize: CANVAS,
			}),
		);
		const changed = after.overlay[0].elements[0] as TextElement;
		expect(changed.id).toBe(caption.id);
		expect(changed.startTime).toBe(caption.startTime);
		expect(changed.duration).toBe(caption.duration);
		expect(changed.params.content).toBe("some long\nwords");
		expect(changed.params["transform.positionY"]).toBe(123);
		expect(textOf(changed)).toBe("some long words");
	});

	test("keeps the title card's line break after the day", () => {
		const before = tracks();
		const card = before.overlay[1].elements[0] as TextElement;
		expect(textOf(card)).toBe("Day 4 A day");
		const after = ok(
			setTextContent({
				tracks: before,
				elementId: card.id,
				text: "Day 4 First climb",
				buildText: fakeText,
				canvasSize: CANVAS,
			}),
		);
		expect((after.overlay[1].elements[0] as TextElement).params.content).toBe(
			"Day 4\nFirst climb",
		);
	});

	test("empty text removes the caption", () => {
		const before = tracks();
		const caption = before.overlay[0].elements[0];
		const after = ok(
			setTextContent({
				tracks: before,
				elementId: caption.id,
				text: " ",
				buildText: fakeText,
				canvasSize: CANVAS,
			}),
		);
		expect(after.overlay[0].elements).toHaveLength(
			before.overlay[0].elements.length - 1,
		);
	});
});
