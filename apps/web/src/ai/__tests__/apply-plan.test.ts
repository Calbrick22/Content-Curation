import { describe, expect, test } from "bun:test";
import { BatchCommand } from "@/commands";
import type { EditorCore } from "@/core";
import type { SubtitleCue } from "@/subtitles/types";
import type { SceneTracks, TextElement, VideoElement } from "@/timeline";
import { DEFAULTS } from "@/timeline/defaults";
import {
	mediaTimeFromSeconds,
	mediaTimeToSeconds,
	ZERO_MEDIA_TIME,
} from "@/wasm";
import {
	allElements,
	buildDraftTracks,
	captionCuesFromWords,
	coverScale,
	type DraftTimelineInput,
	frameAt,
	frameTicks,
	ReplaceSceneTracksCommand,
} from "../apply-plan";
import type { EditPlan, Shot } from "../schemas";
import { timedWords } from "./helpers";

const CANVAS = { width: 1080, height: 1920 };
const FRAME_SEC = 1 / 30;

/** Stands in for the canvas-measuring builder, which needs a DOM. */
function fakeText({ caption }: { caption: SubtitleCue }) {
	return {
		...DEFAULTS.text.element,
		startTime: mediaTimeFromSeconds({ seconds: caption.startTime }),
		duration: mediaTimeFromSeconds({ seconds: caption.duration }),
		params: { ...DEFAULTS.text.element.params, content: caption.text },
	};
}

function shot(
	vStartSec: number,
	vEndSec: number,
	clipId: string,
	sourceInSec: number,
): Shot {
	return {
		vStartSec,
		vEndSec,
		clipId,
		sourceInSec,
		sourceOutSec: sourceInSec + (vEndSec - vStartSec),
		matchType: "literal",
		reason: "test",
	};
}

function plan(shots: Shot[], overrides: Partial<EditPlan> = {}): EditPlan {
	return {
		promptVersion: "test",
		origin: "on-device",
		attempts: 0,
		repairs: [],
		rejectedBecause: [],
		title: "Sent my first release",
		shots,
		overlays: [],
		...overrides,
	};
}

const WORDS = timedWords(
	"Shipped the release today. Then went climbing, which was brilliant. Long day!",
);
const VOICE_SEC = 9.137;

function input(
	overrides: Partial<DraftTimelineInput> = {},
): DraftTimelineInput {
	return {
		// Awkward times on purpose: none of them fall on a frame.
		plan: plan([
			shot(0, 2.517, "laptop", 1.234),
			shot(2.517, 5.031, "wall", 0),
			shot(5.031, 7.348, "photo", 0),
			shot(7.348, VOICE_SEC, "laptop", 8.2),
		]),
		clips: [
			{
				id: "laptop",
				name: "laptop.mov",
				type: "video",
				durationSec: 10,
				width: 1080,
				height: 1920,
			},
			{
				id: "wall",
				name: "wall.mp4",
				type: "video",
				durationSec: 6.4,
				width: 1920,
				height: 1080,
			},
			{
				id: "photo",
				name: "summit.jpg",
				type: "image",
				width: 3000,
				height: 4000,
			},
		],
		voiceover: {
			id: "voice",
			name: "voiceover-day-3.m4a",
			durationSec: VOICE_SEC,
		},
		words: WORDS,
		dayLabel: "Day 3",
		canvasSize: CANVAS,
		...overrides,
	};
}

function build(overrides: Partial<DraftTimelineInput> = {}): SceneTracks {
	return buildDraftTracks({
		input: input(overrides),
		mainTrack: { id: "main", name: "Main" },
		buildText: fakeText,
	});
}

const seconds = (time: number) => mediaTimeToSeconds({ time: time as never });

describe("buildDraftTracks", () => {
	test("shots match the plan to the frame, with no gaps or overlaps", () => {
		const tracks = build();
		const shots = tracks.main.elements;
		const planned = input().plan.shots;
		expect(shots.map((element) => element.mediaId)).toEqual(
			planned.map((item) => item.clipId),
		);

		let expectedStart = ZERO_MEDIA_TIME as number;
		for (const [index, element] of shots.entries()) {
			const item = planned[index];
			expect(element.startTime).toBe(frameTicks(frameAt(item.vStartSec)));
			expect(element.startTime as number).toBe(expectedStart);
			expect(
				Math.abs(seconds(element.startTime) - item.vStartSec),
			).toBeLessThanOrEqual(FRAME_SEC / 2);
			const end = element.startTime + element.duration;
			expect(Math.abs(seconds(end) - item.vEndSec)).toBeLessThanOrEqual(
				FRAME_SEC / 2,
			);
			// Whole frames only.
			expect((element.duration / frameTicks(1)) % 1).toBe(0);
			expectedStart = end;
		}
		expect(expectedStart).toBe(frameTicks(frameAt(VOICE_SEC)));
	});

	test("video shots play the planned footage and stay inside the clip", () => {
		const shots = build().main.elements as VideoElement[];
		const [first, , , last] = shots;
		expect(seconds(first.trimStart)).toBeCloseTo(1.234, 3);
		for (const element of [first, last]) {
			expect(element.sourceDuration).toBe(
				mediaTimeFromSeconds({ seconds: 10 }),
			);
			expect(element.trimStart + element.duration + element.trimEnd).toBe(
				element.sourceDuration as number,
			);
			expect(element.trimEnd).toBeGreaterThanOrEqual(0);
		}
		// 8.2 + 1.789 runs past the 10 s clip once rounded; it's pulled back.
		expect(seconds(last.trimStart + last.duration)).toBeLessThanOrEqual(10);
	});

	test("clips are muted and cropped to fill 9:16", () => {
		const [vertical, landscape, photo] = build().main.elements;
		expect(vertical.params.muted).toBe(true);
		expect(landscape.params.muted).toBe(true);
		expect(vertical.params["transform.scaleX"]).toBe(1);
		expect(landscape.params["transform.scaleX"]).toBeCloseTo(
			(1920 / 1080) ** 2,
			5,
		);
		expect(landscape.params["transform.scaleY"]).toBe(
			landscape.params["transform.scaleX"],
		);
		expect(photo.type).toBe("image");
		expect(photo.params["transform.scaleX"]).toBeCloseTo(
			coverScale({ source: { width: 3000, height: 4000 }, canvas: CANVAS }),
			5,
		);
	});

	test("the voiceover runs from zero on its own audio track", () => {
		const { audio } = build();
		expect(audio).toHaveLength(1);
		const [voice] = audio[0].elements;
		expect(voice.type).toBe("audio");
		expect(voice.startTime).toBe(ZERO_MEDIA_TIME);
		expect(seconds(voice.duration)).toBeCloseTo(VOICE_SEC, 3);
		expect(voice.sourceType === "upload" && voice.mediaId).toBe("voice");
	});

	test("captions are short, in order, frame-aligned and never overlap", () => {
		const captions = build().overlay[0].elements as TextElement[];
		expect(captions.length).toBeGreaterThan(3);
		let previousEnd = 0;
		for (const caption of captions) {
			const text = String(caption.params.content);
			expect(text.split(" ").length).toBeLessThanOrEqual(3);
			expect(caption.startTime).toBeGreaterThanOrEqual(previousEnd);
			expect((caption.startTime / frameTicks(1)) % 1).toBe(0);
			previousEnd = caption.startTime + caption.duration;
		}
		expect(previousEnd).toBeLessThanOrEqual(frameTicks(frameAt(VOICE_SEC)));
		const texts = captions.map((caption) => caption.params.content);
		// A sentence end closes a caption even when there's room for more.
		expect(texts).toContain("release today.");
		expect(texts.join(" ")).toBe(WORDS.map((word) => word.text).join(" "));
	});

	test("the title card shows the day and the plan's title first", () => {
		const titleTrack = build().overlay[1];
		const [card] = titleTrack.elements as TextElement[];
		expect(card.params.content).toBe("Day 3\nSent my first release");
		expect(card.startTime).toBe(ZERO_MEDIA_TIME);
		expect(seconds(card.duration)).toBeCloseTo(2.5, 5);
	});

	test("overlays go after the title card and are skipped when empty", () => {
		const tracks = build({
			plan: plan(input().plan.shots, {
				overlays: [
					{ atSec: 1, durationSec: 3, text: "v1.0" },
					{ atSec: 6, durationSec: 1, text: "  " },
				],
			}),
		});
		const [, overlay] = tracks.overlay[1].elements as TextElement[];
		expect(overlay.params.content).toBe("v1.0");
		expect(seconds(overlay.startTime)).toBeCloseTo(2.5, 5);
		expect(tracks.overlay[1].elements).toHaveLength(2);
	});

	test("captions and title can be turned off; unknown clips are skipped", () => {
		const tracks = build({
			showCaptions: false,
			showTitle: false,
			plan: plan([shot(0, 4, "laptop", 0), shot(4, VOICE_SEC, "gone", 0)]),
		});
		expect(tracks.overlay).toHaveLength(0);
		expect(tracks.main.elements).toHaveLength(1);
		expect(tracks.main.id).toBe("main");
	});
});

describe("captionCuesFromWords", () => {
	test("fills short pauses but lets long ones go blank", () => {
		const cues = captionCuesFromWords({
			words: [
				{ text: "one", start: 0, end: 0.3 },
				{ text: "two", start: 0.4, end: 0.7 },
				{ text: "three", start: 3, end: 3.3 },
			],
			durationSec: 5,
		});
		expect(cues.map((cue) => cue.text)).toEqual(["one two", "three"]);
		expect(cues[0].endSec).toBeCloseTo(1, 5);
		expect(cues[1].endSec).toBeCloseTo(3.6, 5);
	});
});

describe("ReplaceSceneTracksCommand in a batch", () => {
	test("one undo puts back exactly what was there", () => {
		const before: SceneTracks = {
			overlay: [],
			main: {
				id: "main",
				name: "Main",
				type: "video",
				elements: [],
				muted: false,
				hidden: false,
			},
			audio: [],
		};
		let current = before;
		const editor = {
			scenes: { getActiveScene: () => ({ tracks: current }) },
			timeline: {
				updateTracks: (tracks: SceneTracks) => {
					current = tracks;
				},
			},
		} as unknown as EditorCore;
		const draft = build();
		const batch = new BatchCommand([
			new ReplaceSceneTracksCommand(editor, draft),
		]);

		batch.execute();
		expect(allElements(current).length).toBe(allElements(draft).length);
		batch.undo();
		expect(current).toBe(before);
		batch.redo();
		expect(current).toBe(draft);
	});
});
