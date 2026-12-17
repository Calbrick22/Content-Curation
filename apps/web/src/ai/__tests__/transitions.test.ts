import { describe, expect, test } from "bun:test";
import { resolveOpacityAtTime } from "@/animation/values";
import { resolveAnimationPathValueAtTime } from "@/animation/resolve";
import type { SubtitleCue } from "@/subtitles/types";
import type { SceneTracks, VideoElement, VideoTrack } from "@/timeline";
import { DEFAULTS } from "@/timeline/defaults";
import { nudgeCut, setFadeInto, swapShotClip } from "@/daily/tweaks";
import { mediaTimeFromSeconds, mediaTimeToSeconds } from "@/wasm";
import {
	buildDraftTracks,
	DRAFT_FPS,
	type DraftClipSource,
	type DraftTimelineInput,
} from "../apply-plan";
import type { MediaAsset } from "@/media/types";
import { CLIP_END_MARGIN_SEC, clipDuration } from "../build-draft";
import type { MatchType, Shot } from "../schemas";
import { crossfadeCuts, motionOf, TRANSITIONS } from "../transitions";

const CANVAS = { width: 1080, height: 1920 };
const sec = (time: number) => mediaTimeToSeconds({ time: time as never });

function fakeText({ caption }: { caption: SubtitleCue }) {
	return {
		...DEFAULTS.text.element,
		startTime: mediaTimeFromSeconds({ seconds: caption.startTime }),
		duration: mediaTimeFromSeconds({ seconds: caption.duration }),
		params: { ...DEFAULTS.text.element.params, content: caption.text },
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
		durationSec: 8,
		width: 1920,
		height: 1080,
	},
	{
		id: "c",
		name: "c.mov",
		type: "video",
		durationSec: 3,
		width: 1080,
		height: 1920,
	},
	{ id: "pic", name: "pic.jpg", type: "image", width: 1000, height: 1000 },
];

function shot(
	vStartSec: number,
	vEndSec: number,
	clipId: string,
	sourceInSec: number,
	matchType: MatchType = "literal",
): Shot {
	return {
		vStartSec,
		vEndSec,
		clipId,
		sourceInSec,
		sourceOutSec: sourceInSec + (vEndSec - vStartSec),
		matchType,
		reason: "",
	};
}

function build(
	shots: Shot[],
	overrides: Partial<DraftTimelineInput> = {},
): SceneTracks {
	return buildDraftTracks({
		input: {
			plan: {
				promptVersion: "t",
				origin: "on-device",
				attempts: 0,
				repairs: [],
				rejectedBecause: [],
				title: "",
				overlays: [],
				shots,
			},
			clips: CLIPS,
			voiceover: { id: "v", name: "v.m4a", durationSec: 12 },
			words: [{ text: "Hi.", start: 0.2, end: 0.5 }],
			dayLabel: "Day 1",
			canvasSize: CANVAS,
			...overrides,
		},
		mainTrack: { id: "main", name: "Main" },
		buildText: fakeText,
	});
}

function fades(tracks: SceneTracks): VideoElement[] {
	const track = tracks.overlay.find(
		(item) => item.name === TRANSITIONS.trackName,
	) as VideoTrack | undefined;
	return (track?.elements ?? []) as VideoElement[];
}

function ok(result: { tracks: SceneTracks } | { error: string }) {
	if ("error" in result) throw new Error(result.error);
	return result.tracks;
}

describe("crossfades in the draft", () => {
	// a (sure) | b (filler) | c (filler) | a (sure) | pic (sure)
	const tracks = build([
		shot(0, 3, "a", 1),
		shot(3, 6, "b", 2, "filler"),
		shot(6, 8, "c", 0.5, "filler"),
		shot(8, 10, "a", 5),
		shot(10, 12, "pic", 0),
	]);

	test("cuts next to an unsure stretch fade; sure-to-sure cuts stay hard", () => {
		expect([...crossfadeCuts(tracks)].sort()).toEqual([1, 2, 3]);
	});

	test("the transitions track sits just above the clips, under the text", () => {
		const names = tracks.overlay.map((track) => track.name);
		expect(names.at(-1)).toBe(TRANSITIONS.trackName);
		expect(names.indexOf("Captions")).toBeLessThan(
			names.indexOf(TRANSITIONS.trackName),
		);
	});

	test("the incoming shot starts early with earlier footage and fades in", () => {
		const shots = tracks.main.elements as VideoElement[];
		const fade = fades(tracks).find((item) => item.name === "Crossfade 1");
		if (!fade) throw new Error("no fade into shot 1");
		const incoming = shots[1];
		expect(fade.mediaId).toBe("b");
		expect(sec(fade.duration)).toBeCloseTo(TRANSITIONS.crossfadeSec - 0.017, 1);
		expect(fade.startTime + fade.duration).toBe(incoming.startTime);
		expect(fade.trimStart + fade.duration).toBe(incoming.trimStart);
		// Fully see-through at the start, solid at the cut.
		const opacity = (t: number) =>
			resolveOpacityAtTime({
				baseOpacity: 1,
				animations: fade.animations,
				localTime: t,
			});
		expect(opacity(0)).toBeCloseTo(0, 5);
		expect(opacity(fade.duration / 2)).toBeCloseTo(0.5, 2);
		expect(opacity(fade.duration)).toBeCloseTo(1, 5);
		expect(fade.params.muted).toBe(true);
	});

	test("with no earlier footage, the outgoing shot runs on and fades out", () => {
		// c starts at 0 s in its clip, so b runs on into it instead.
		const t = build([
			shot(0, 3, "b", 1, "filler"),
			shot(3, 6, "c", 0, "filler"),
		]);
		const [fade] = fades(t);
		const outgoing = t.main.elements[0] as VideoElement;
		expect(fade.mediaId).toBe("b");
		expect(fade.startTime as number).toBe(
			outgoing.startTime + outgoing.duration,
		);
		expect(fade.trimStart as number).toBe(
			outgoing.trimStart + outgoing.duration,
		);
		expect(
			resolveOpacityAtTime({
				baseOpacity: 1,
				animations: fade.animations,
				localTime: 0,
			}),
		).toBeCloseTo(1, 5);
	});

	test("every shot zooms slowly, alternating in and out", () => {
		const shots = tracks.main.elements;
		expect(shots.map((item) => motionOf(item))).toEqual([
			"in",
			"out",
			"in",
			"out",
			"in",
		]);
		const first = shots[0];
		const scale = Number(first.params["transform.scaleX"]);
		const at = (t: number) =>
			resolveAnimationPathValueAtTime({
				animations: first.animations,
				propertyPath: "transform.scaleX",
				localTime: t,
				fallbackValue: scale,
			});
		expect(at(0)).toBeCloseTo(scale, 6);
		expect(at(first.duration)).toBeCloseTo(scale * (1 + TRANSITIONS.zoom), 6);
	});

	test("a fade copy holds the zoom where its shot starts, so nothing jumps", () => {
		const fade = fades(tracks).find((item) => item.name === "Crossfade 1");
		const incoming = tracks.main.elements[1];
		// Shot 1 zooms out, so it starts at its biggest.
		expect(Number(fade?.params["transform.scaleX"])).toBeCloseTo(
			Number(incoming.params["transform.scaleX"]) * (1 + TRANSITIONS.zoom),
			6,
		);
	});

	test("options: all cuts, no cuts, no motion", () => {
		const shots = [shot(0, 3, "a", 1), shot(3, 6, "b", 2)];
		expect(fades(build(shots))).toHaveLength(0);
		expect(fades(build(shots, { crossfades: "all" }))).toHaveLength(1);
		expect(
			build(shots, { motion: false }).main.elements.map((item) =>
				motionOf(item),
			),
		).toEqual([null, null]);
		expect(
			fades(
				build([shot(0, 3, "a", 1, "filler"), shot(3, 6, "b", 2, "filler")], {
					crossfades: "none",
				}),
			),
		).toHaveLength(0);
	});
});

describe("tweaks keep transitions in step", () => {
	const base = () =>
		build([
			shot(0, 3, "a", 1, "filler"),
			shot(3, 6, "b", 2, "filler"),
			shot(6, 9, "a", 5),
		]);

	test("moving a cut moves its crossfade and refits the zoom", () => {
		const before = base();
		const after = ok(
			nudgeCut({ tracks: before, index: 0, deltaSec: 0.5, fps: DRAFT_FPS }),
		);
		const fade = fades(after).find((item) => item.name === "Crossfade 1");
		const incoming = after.main.elements[1];
		expect(fade && fade.startTime + fade.duration).toBe(incoming.startTime);
		const left = after.main.elements[0];
		const keys = (
			left.animations?.["transform.scaleX"] as { keys: { time: number }[] }
		).keys;
		expect(keys.at(-1)?.time).toBe(left.duration);
	});

	test("swapping a clip keeps its zoom and rebuilds the fade from the new clip", () => {
		const before = base();
		const after = ok(
			swapShotClip({
				tracks: before,
				elementId: before.main.elements[1].id,
				clip: CLIPS[3],
				canvasSize: CANVAS,
			}),
		);
		expect(motionOf(after.main.elements[1])).toBe("out");
		const fade = fades(after).find((item) => item.name === "Crossfade 1");
		expect(fade?.mediaId).toBe("pic");
	});

	test("a fade can be turned off and on for one cut", () => {
		const before = base();
		const off = ok(setFadeInto({ tracks: before, index: 1, on: false }));
		expect(crossfadeCuts(off).has(1)).toBe(false);
		const on = ok(setFadeInto({ tracks: off, index: 2, on: true }));
		expect(crossfadeCuts(on).has(2)).toBe(true);
	});

	test("turning on a fade the footage can't cover says why", () => {
		// c is 3 s long and used from 0 to 3, a from its very end: nothing spare.
		const t = build([shot(0, 3, "a", 7), shot(3, 6, "c", 0)]);
		const result = setFadeInto({ tracks: t, index: 1, on: true });
		expect("error" in result).toBe(true);
	});
});

describe("no frozen frames", () => {
	test("two parts of the same clip never crossfade, even when asked to", () => {
		const shots = [
			shot(0, 3, "a", 1, "filler"),
			shot(3, 6, "a", 6, "filler"),
			shot(6, 9, "b", 2, "filler"),
		];
		expect([...crossfadeCuts(build(shots))]).toEqual([2]);
		expect([...crossfadeCuts(build(shots, { crossfades: "all" }))]).toEqual([
			2,
		]);
		const result = setFadeInto({ tracks: build(shots), index: 1, on: true });
		expect("error" in result && result.error).toMatch(/same clip/);
	});

	test("a fade doesn't run on into the last moment of a clip", () => {
		// b is 8 s; the shot ends at 7.85 s, so 0.15 s is left: under the
		// margin, and c has no earlier footage either. No fade.
		const tight = build([
			shot(0, 3, "b", 4.85, "filler"),
			shot(3, 6, "c", 0, "filler"),
		]);
		expect(crossfadeCuts(tight).size).toBe(0);
		// With 0.7 s left, the fade runs on and stays clear of the end.
		const roomy = build([
			shot(0, 3, "b", 4.3, "filler"),
			shot(3, 6, "c", 0, "filler"),
		]);
		const [fade] = fades(roomy);
		expect(fade).toBeDefined();
		expect(sec(fade.trimEnd)).toBeGreaterThanOrEqual(
			TRANSITIONS.endMarginSec - 0.001,
		);
	});

	test("moving a cut can't play a clip into its last moment", () => {
		const t = build([shot(0, 3, "b", 4.7), shot(3, 6, "c", 1)]);
		// b ends at 7.7 of 8 s: 0.3 s left. Another 0.1 s would leave 0.2 s,
		// inside the 0.25 s margin.
		expect("error" in nudgeCut({ tracks: t, index: 0, deltaSec: 0.1 })).toBe(
			true,
		);
	});

	test("plans leave the end of each clip alone", () => {
		const asset = { type: "video", duration: 4 } as MediaAsset;
		expect(clipDuration(asset)).toBeCloseTo(4 - CLIP_END_MARGIN_SEC, 6);
	});
});
