/**
 * The small edits the phone editor offers, as pure functions from tracks to
 * tracks: swap a shot's clip, move a cut, change a caption's words. The
 * screen applies the result with ReplaceSceneTracksCommand, so each edit is
 * one undo step.
 */
import type { FrameRate } from "opencut-wasm";
import {
	coverScale,
	DRAFT_FPS,
	DRAFT_STYLE,
	type DraftClipSource,
	frameTicks,
	type TextElementBuilder,
} from "@/ai/apply-plan";
import {
	buildCrossfade,
	crossfadeCuts,
	motionOf,
	refreshTransitions,
	setCrossfades,
	TRANSITIONS,
	withMotion,
} from "@/ai/transitions";
import type { SubtitleStyleOverrides } from "@/subtitles/types";
import type {
	ImageElement,
	SceneTracks,
	TextElement,
	TextTrack,
	VideoElement,
} from "@/timeline";
import { buildElementFromMedia } from "@/timeline/element-utils";
import {
	type MediaTime,
	mediaTimeFromSeconds,
	mediaTimeToSeconds,
	roundMediaTime,
} from "@/wasm";

/** Shorter than this and a shot is a flash, not a shot. */
export const MIN_SHOT_SEC = 0.5;
/** One tap of a nudge button: three frames at 30 fps. */
export const NUDGE_SEC = 0.1;

export type TweakResult = { tracks: SceneTracks } | { error: string };

type Shot = VideoElement | ImageElement;

function seconds(time: number): number {
	return mediaTimeToSeconds({ time: time as MediaTime });
}

/** New shots on the main track, with zooms and crossfades kept in step. */
function withShots(
	tracks: SceneTracks,
	shots: Shot[],
	fps: FrameRate = DRAFT_FPS,
): SceneTracks {
	return refreshTransitions({
		tracks: { ...tracks, main: { ...tracks.main, elements: shots } },
		fps,
	});
}

/**
 * Puts a different clip in a shot, keeping the shot's place and length.
 * The new clip plays from the same point if it's long enough, else from as
 * late as it can.
 */
export function swapShotClip({
	tracks,
	elementId,
	clip,
	canvasSize,
}: {
	tracks: SceneTracks;
	elementId: string;
	clip: DraftClipSource;
	canvasSize: { width: number; height: number };
}): TweakResult {
	const shots = tracks.main.elements;
	const index = shots.findIndex((shot) => shot.id === elementId);
	if (index < 0) return { error: "That shot isn't on the timeline any more." };
	const old = shots[index];
	const built = buildElementFromMedia({
		mediaId: clip.id,
		mediaType: clip.type,
		name: clip.name,
		duration: old.duration,
		startTime: old.startTime,
	}) as Omit<VideoElement, "id"> | Omit<ImageElement, "id">;
	const scale = coverScale({ source: clip, canvas: canvasSize });
	const params = {
		...built.params,
		"transform.scaleX": scale,
		"transform.scaleY": scale,
	};

	let next: Shot;
	if (built.type === "image") {
		next = withMotion({ ...built, id: old.id, params }, motionOf(old));
	} else {
		const sourceDuration = mediaTimeFromSeconds({
			seconds: clip.durationSec ?? seconds(old.duration),
		});
		if (sourceDuration < old.duration) {
			return {
				error: `${clip.name} is shorter than this shot. Pick a longer clip or shorten the shot first.`,
			};
		}
		const trimStart = roundMediaTime({
			time: Math.min(old.trimStart, sourceDuration - old.duration),
		});
		next = withMotion(
			{
				...built,
				id: old.id,
				trimStart,
				trimEnd: roundMediaTime({
					time: sourceDuration - trimStart - old.duration,
				}),
				sourceDuration,
				params: { ...params, muted: true },
			},
			motionOf(old),
		);
	}
	return {
		tracks: withShots(
			tracks,
			shots.map((shot, i) => (i === index ? next : shot)),
		),
	};
}

/**
 * Moves the cut between shot `index` and the next one by `deltaSec`
 * (positive is later), rounded to whole frames. The left shot plays on
 * into its footage; the right one starts that much later into its own.
 */
export function nudgeCut({
	tracks,
	index,
	deltaSec,
	fps = DRAFT_FPS,
}: {
	tracks: SceneTracks;
	/** The shot before the cut. */
	index: number;
	deltaSec: number;
	fps?: FrameRate;
}): TweakResult {
	const shots = tracks.main.elements;
	const left = shots[index];
	const right = shots[index + 1];
	if (!left || !right) return { error: "There's no cut there." };
	const frames = Math.round(deltaSec * (fps.numerator / fps.denominator));
	if (frames === 0) return { tracks };
	const delta = (frames < 0 ? -1 : 1) * frameTicks(Math.abs(frames), fps);
	const minShot = mediaTimeFromSeconds({ seconds: MIN_SHOT_SEC });

	if (left.duration + delta < minShot || right.duration - delta < minShot) {
		return { error: "A shot can't be shorter than half a second." };
	}
	if (
		left.type === "video" &&
		left.trimEnd - delta <
			mediaTimeFromSeconds({ seconds: TRANSITIONS.endMarginSec })
	) {
		return { error: `${left.name} has no more footage after this point.` };
	}
	if (right.type === "video" && right.trimStart + delta < 0) {
		return { error: `${right.name} has no earlier footage to show.` };
	}

	const nextLeft: Shot = {
		...left,
		duration: roundMediaTime({ time: left.duration + delta }),
		...(left.type === "video"
			? { trimEnd: roundMediaTime({ time: left.trimEnd - delta }) }
			: {}),
	};
	const nextRight: Shot = {
		...right,
		startTime: roundMediaTime({ time: right.startTime + delta }),
		duration: roundMediaTime({ time: right.duration - delta }),
		...(right.type === "video"
			? { trimStart: roundMediaTime({ time: right.trimStart + delta }) }
			: {}),
	};
	return {
		tracks: withShots(
			tracks,
			shots.map((shot, i) =>
				i === index ? nextLeft : i === index + 1 ? nextRight : shot,
			),
			fps,
		),
	};
}

/** True when the cut into shot `index` crossfades. */
export function hasFadeInto(tracks: SceneTracks, index: number): boolean {
	return crossfadeCuts(tracks).has(index);
}

/**
 * Turns the crossfade into shot `index` (from the shot before) on or off.
 * Fails with a reason when neither clip has footage to spare for it.
 */
export function setFadeInto({
	tracks,
	index,
	on,
	fps = DRAFT_FPS,
}: {
	tracks: SceneTracks;
	index: number;
	on: boolean;
	fps?: FrameRate;
}): TweakResult {
	const shots = tracks.main.elements;
	if (index < 1 || index >= shots.length)
		return { error: "There's no cut there." };
	const cuts = crossfadeCuts(tracks);
	if (on) {
		if (shots[index - 1].mediaId === shots[index].mediaId) {
			return {
				error:
					"Both shots come from the same clip, so they can't fade into each other.",
			};
		}
		if (!buildCrossfade({ shots, index, fps })) {
			return {
				error:
					"These shots are too short, or their clips have no footage to spare, for a fade.",
			};
		}
		cuts.add(index);
	} else {
		cuts.delete(index);
	}
	return { tracks: setCrossfades({ tracks, cuts, fps }) };
}

function styleForTrack(
	track: TextTrack,
	element: TextElement,
): SubtitleStyleOverrides {
	if (track.name === "Title") {
		return element.name === "Title card"
			? DRAFT_STYLE.title.style
			: DRAFT_STYLE.overlay.style;
	}
	return DRAFT_STYLE.caption.style;
}

/** The words of a text element as one line, for editing. */
export function textOf(element: TextElement): string {
	return String(element.params.content ?? "").replace(/\s*\n\s*/g, " ");
}

/**
 * Changes a caption's (or the title card's) words, re-wrapped and
 * re-centred in the draft's style. Empty text removes it.
 */
export function setTextContent({
	tracks,
	elementId,
	text,
	buildText,
	canvasSize,
}: {
	tracks: SceneTracks;
	elementId: string;
	text: string;
	buildText: TextElementBuilder;
	canvasSize: { width: number; height: number };
}): TweakResult {
	const trackIndex = tracks.overlay.findIndex(
		(track) =>
			track.type === "text" &&
			track.elements.some((element) => element.id === elementId),
	);
	if (trackIndex < 0)
		return { error: "That caption isn't on the timeline any more." };
	const track = tracks.overlay[trackIndex] as TextTrack;
	const element = track.elements.find(
		(item) => item.id === elementId,
	) as TextElement;
	const words = text.trim().replace(/\s+/g, " ");

	let elements: TextElement[];
	if (!words) {
		elements = track.elements.filter((item) => item.id !== elementId);
	} else {
		const built = buildText({
			index: 0,
			caption: {
				// The title card keeps its line break after "Day N".
				text:
					element.name === "Title card"
						? words.replace(/^(Day \d+)\s+/, "$1\n")
						: words,
				startTime: seconds(element.startTime),
				duration: seconds(element.duration),
				style: styleForTrack(track, element),
			},
			canvasSize,
		});
		const next: TextElement = {
			...element,
			params: {
				...element.params,
				content: built.params.content,
				"transform.positionX": built.params["transform.positionX"],
				"transform.positionY": built.params["transform.positionY"],
			},
		};
		elements = track.elements.map((item) =>
			item.id === elementId ? next : item,
		);
	}
	return {
		tracks: {
			...tracks,
			overlay: tracks.overlay.map((item, i) =>
				i === trackIndex ? { ...track, elements } : item,
			),
		},
	};
}
