/**
 * Turns a checked EditPlan into the day's timeline: one undoable command
 * that sets the 9:16 canvas and replaces the tracks with the voiceover,
 * the clips (muted, cropped to fill), TikTok-style captions and a title
 * card. Depends only on the plan and the editor's command API.
 */
import type { FrameRate } from "opencut-wasm";
import {
	BatchCommand,
	Command,
	UpdateProjectSettingsCommand,
} from "@/commands";
import type { EditorCore } from "@/core";
import { buildSubtitleTextElement } from "@/subtitles/build-subtitle-text-element";
import type { SubtitleCue, SubtitleStyleOverrides } from "@/subtitles/types";
import type {
	AudioTrack,
	CreateTextElement,
	ImageElement,
	SceneTracks,
	TextElement,
	TextTrack,
	TimelineElement,
	VideoElement,
	VideoTrack,
} from "@/timeline";
import { buildElementFromMedia } from "@/timeline/element-utils";
import { buildEmptyTrack } from "@/timeline/placement/track-factory";
import type { TranscriptionWord } from "@/transcription/types";
import { generateUUID } from "@/utils/id";
import {
	type MediaTime,
	mediaTimeFromSeconds,
	roundMediaTime,
	TICKS_PER_SECOND,
	ZERO_MEDIA_TIME,
} from "@/wasm";
import type { EditPlan, Shot as PlanShot } from "./schemas";
import { setCrossfades, withMotion } from "./transitions";

/** Every draft is 30 fps, whatever the clips were filmed at. */
export const DRAFT_FPS: FrameRate = { numerator: 30, denominator: 1 };

/**
 * TikTok covers the bottom ~20% (caption, sound) and a column on the right
 * (like, comment, share), so captions sit above and left of those.
 */
export const DRAFT_STYLE = {
	caption: {
		maxWords: 3,
		maxChars: 16,
		/** A pause this long ends a caption even if it has room for more words. */
		breakOnPauseSec: 0.35,
		/** Captions stay up this long after the last word if nothing follows. */
		holdSec: 0.3,
		style: {
			fontFamily: "Arial",
			fontWeight: "bold",
			fontSize: 5,
			color: "#ffffff",
			lineHeight: 1.15,
			background: {
				enabled: true,
				color: "rgba(0, 0, 0, 0.6)",
				cornerRadius: 24,
				paddingX: 90,
				paddingY: 50,
			},
			placement: {
				verticalAlign: "bottom",
				marginVerticalRatio: 0.3,
				marginLeftRatio: 0.08,
				marginRightRatio: 0.18,
			},
		} satisfies SubtitleStyleOverrides,
	},
	title: {
		durationSec: 2.5,
		style: {
			fontFamily: "Arial",
			fontWeight: "bold",
			fontSize: 5.5,
			color: "#ffffff",
			lineHeight: 1.1,
			background: {
				enabled: true,
				color: "rgba(0, 0, 0, 0.6)",
				cornerRadius: 28,
				paddingX: 70,
				paddingY: 45,
			},
			placement: {
				verticalAlign: "top",
				marginVerticalRatio: 0.12,
				marginLeftRatio: 0.08,
				marginRightRatio: 0.18,
			},
		} satisfies SubtitleStyleOverrides,
	},
	overlay: {
		style: {
			fontFamily: "Arial",
			fontWeight: "bold",
			fontSize: 4.5,
			color: "#111111",
			background: { enabled: true, color: "#ffffff", cornerRadius: 20 },
			placement: {
				verticalAlign: "top",
				marginVerticalRatio: 0.26,
				marginLeftRatio: 0.08,
				marginRightRatio: 0.18,
			},
		} satisfies SubtitleStyleOverrides,
	},
} as const;

export interface DraftClipSource {
	id: string;
	name: string;
	type: "video" | "image";
	/** Missing for images, and for videos whose length couldn't be read. */
	durationSec?: number;
	width?: number;
	height?: number;
}

export interface DraftVoiceSource {
	id: string;
	name: string;
	durationSec: number;
}

export interface DraftTimelineInput {
	plan: EditPlan;
	clips: DraftClipSource[];
	voiceover: DraftVoiceSource;
	words: TranscriptionWord[];
	/** "Day 12", shown with the plan's title for the first seconds. */
	dayLabel: string;
	canvasSize: { width: number; height: number };
	fps?: FrameRate;
	showCaptions?: boolean;
	showTitle?: boolean;
	/**
	 * Which cuts crossfade. "auto": where no clip clearly fits either side.
	 * Default "auto".
	 */
	crossfades?: "auto" | "all" | "none";
	/** A slow zoom on every shot, alternating in and out. Default true. */
	motion?: boolean;
}

/**
 * True when the cut into `next` should be soft rather than a hard cut. Never
 * between two parts of the same clip (see buildCrossfade).
 */
export function wantsCrossfade(previous: PlanShot, next: PlanShot): boolean {
	return (
		previous.clipId !== next.clipId &&
		(previous.matchType === "filler" || next.matchType === "filler")
	);
}

export type TextElementBuilder = (args: {
	index: number;
	caption: SubtitleCue;
	canvasSize: { width: number; height: number };
}) => CreateTextElement;

// ---------------------------------------------------------------- time

function framesPerSecond(fps: FrameRate): number {
	return fps.numerator / fps.denominator;
}

/** The frame a time falls on, rounded to the nearest frame. */
export function frameAt(seconds: number, fps: FrameRate = DRAFT_FPS): number {
	return Math.round(seconds * framesPerSecond(fps));
}

export function frameTicks(
	frame: number,
	fps: FrameRate = DRAFT_FPS,
): MediaTime {
	return roundMediaTime({
		time: (frame * TICKS_PER_SECOND * fps.denominator) / fps.numerator,
	});
}

/** Time snapped to the nearest frame, as MediaTime. */
export function snapToFrame(
	seconds: number,
	fps: FrameRate = DRAFT_FPS,
): MediaTime {
	return frameTicks(frameAt(seconds, fps), fps);
}

// ---------------------------------------------------------------- captions

const SENTENCE_END = /[.!?…]["')\]]*$/;
const CLAUSE_END = /[,;:]["')\]]*$/;

/**
 * Short, word-timed captions in the TikTok style: up to three words, broken
 * at sentence ends, commas and pauses, each shown until the next begins.
 */
export function captionCuesFromWords({
	words,
	durationSec,
	maxWords = DRAFT_STYLE.caption.maxWords,
	maxChars = DRAFT_STYLE.caption.maxChars,
	breakOnPauseSec = DRAFT_STYLE.caption.breakOnPauseSec,
	holdSec = DRAFT_STYLE.caption.holdSec,
}: {
	words: TranscriptionWord[];
	durationSec: number;
	maxWords?: number;
	maxChars?: number;
	breakOnPauseSec?: number;
	holdSec?: number;
}): CaptionCueTiming[] {
	const clean = words
		.map((word) => ({ ...word, text: word.text.trim() }))
		.filter((word) => word.text.length > 0 && word.end > word.start);

	const groups: TranscriptionWord[][] = [];
	let current: TranscriptionWord[] = [];
	for (const [index, word] of clean.entries()) {
		const text = [...current, word].map((w) => w.text).join(" ");
		if (
			current.length > 0 &&
			(current.length >= maxWords || text.length > maxChars)
		) {
			groups.push(current);
			current = [];
		}
		current.push(word);
		const next = clean[index + 1];
		const pause = next ? next.start - word.end : Number.POSITIVE_INFINITY;
		if (
			SENTENCE_END.test(word.text) ||
			CLAUSE_END.test(word.text) ||
			pause >= breakOnPauseSec
		) {
			groups.push(current);
			current = [];
		}
	}
	if (current.length > 0) groups.push(current);

	return groups.map((group, index) => {
		const start = group[0].start;
		const lastEnd = group[group.length - 1].end;
		const nextStart = groups[index + 1]?.[0].start ?? Number.POSITIVE_INFINITY;
		// Fill short pauses so captions don't flicker, but don't linger.
		const end = Math.min(
			nextStart,
			durationSec,
			nextStart - lastEnd <= breakOnPauseSec ? nextStart : lastEnd + holdSec,
		);
		return {
			text: group.map((word) => word.text).join(" "),
			startSec: start,
			endSec: Math.max(end, lastEnd),
		};
	});
}

export interface CaptionCueTiming {
	text: string;
	startSec: number;
	endSec: number;
}

// ---------------------------------------------------------------- tracks

/** Scale that makes a contain-fitted source fill the canvas (crop, no bars). */
export function coverScale({
	source,
	canvas,
}: {
	source: { width?: number; height?: number };
	canvas: { width: number; height: number };
}): number {
	if (!source.width || !source.height) return 1;
	const contain = Math.min(
		canvas.width / source.width,
		canvas.height / source.height,
	);
	const cover = Math.max(
		canvas.width / source.width,
		canvas.height / source.height,
	);
	return cover / contain;
}

function textElementAt({
	buildText,
	index,
	text,
	startFrame,
	endFrame,
	fps,
	name,
	style,
	canvasSize,
}: {
	buildText: TextElementBuilder;
	index: number;
	text: string;
	startFrame: number;
	endFrame: number;
	fps: FrameRate;
	name: string;
	style: SubtitleStyleOverrides;
	canvasSize: { width: number; height: number };
}): TextElement {
	const built = buildText({
		index,
		caption: {
			text,
			startTime: startFrame / framesPerSecond(fps),
			duration: (endFrame - startFrame) / framesPerSecond(fps),
			style,
		},
		canvasSize,
	});
	return {
		...built,
		id: generateUUID(),
		name,
		// Frame-exact, rather than the builder's seconds round trip.
		startTime: frameTicks(startFrame, fps),
		duration: frameTicks(endFrame - startFrame, fps),
	};
}

/**
 * The draft's tracks, top to bottom: captions, title and overlays, clips on
 * the main track, then the voiceover. Shot boundaries are snapped to frames
 * once and shared by neighbours, so shots never gap or overlap.
 */
export function buildDraftTracks({
	input,
	mainTrack,
	buildText = buildSubtitleTextElement,
}: {
	input: DraftTimelineInput;
	/** The scene's existing main track, kept so its id stays stable. */
	mainTrack: Pick<VideoTrack, "id" | "name">;
	buildText?: TextElementBuilder;
}): SceneTracks {
	const fps = input.fps ?? DRAFT_FPS;
	const { plan, canvasSize } = input;
	const clips = new Map(input.clips.map((clip) => [clip.id, clip]));
	const voiceFrames = frameAt(input.voiceover.durationSec, fps);

	const shots: (VideoElement | ImageElement)[] = [];
	/** The plan shot behind each element, to decide its cuts. */
	const planned: PlanShot[] = [];
	for (const shot of plan.shots) {
		const clip = clips.get(shot.clipId);
		if (!clip) continue;
		const startFrame = frameAt(shot.vStartSec, fps);
		const endFrame = Math.min(frameAt(shot.vEndSec, fps), voiceFrames);
		if (endFrame <= startFrame) continue;

		const duration = frameTicks(endFrame - startFrame, fps);
		const startTime = frameTicks(startFrame, fps);
		const base = buildElementFromMedia({
			mediaId: clip.id,
			mediaType: clip.type,
			name: clip.name,
			duration,
			startTime,
		}) as Omit<VideoElement, "id"> | Omit<ImageElement, "id">;
		const scale = coverScale({ source: clip, canvas: canvasSize });
		const params = {
			...base.params,
			"transform.scaleX": scale,
			"transform.scaleY": scale,
		};

		planned.push(shot);
		if (base.type === "image") {
			shots.push({ ...base, id: generateUUID(), params });
			continue;
		}

		const sourceDuration = mediaTimeFromSeconds({
			seconds: clip.durationSec ?? shot.sourceOutSec,
		});
		// Rounding to frames can push the window a tick past the end.
		const latestIn = Math.max(0, sourceDuration - duration);
		const trimStart = roundMediaTime({
			time: Math.min(
				mediaTimeFromSeconds({ seconds: Math.max(0, shot.sourceInSec) }),
				latestIn,
			),
		});
		shots.push({
			...base,
			id: generateUUID(),
			trimStart,
			trimEnd: roundMediaTime({
				time: Math.max(0, sourceDuration - trimStart - duration),
			}),
			sourceDuration,
			// Muted per clip, so one clip's sound can be turned back on.
			params: { ...params, muted: true },
		});
	}

	const voiceElement = buildElementFromMedia({
		mediaId: input.voiceover.id,
		mediaType: "audio",
		name: input.voiceover.name,
		duration: mediaTimeFromSeconds({ seconds: input.voiceover.durationSec }),
		startTime: ZERO_MEDIA_TIME,
	});
	const voiceTrack: AudioTrack = {
		...buildEmptyTrack({
			id: generateUUID(),
			type: "audio",
			name: "Voiceover",
		}),
		elements: [
			{ ...voiceElement, id: generateUUID() } as AudioTrack["elements"][number],
		],
	};

	const overlay: TextTrack[] = [];

	if (input.showCaptions !== false) {
		const cues = captionCuesFromWords({
			words: input.words,
			durationSec: input.voiceover.durationSec,
		});
		const captions: TextElement[] = [];
		let lastEndFrame = 0;
		for (const [index, cue] of cues.entries()) {
			const startFrame = Math.max(frameAt(cue.startSec, fps), lastEndFrame);
			const endFrame = Math.min(frameAt(cue.endSec, fps), voiceFrames);
			if (endFrame <= startFrame) continue;
			captions.push(
				textElementAt({
					buildText,
					index,
					text: cue.text,
					startFrame,
					endFrame,
					fps,
					name: `Caption ${captions.length + 1}`,
					style: DRAFT_STYLE.caption.style,
					canvasSize,
				}),
			);
			lastEndFrame = endFrame;
		}
		if (captions.length > 0) {
			overlay.push({
				...buildEmptyTrack({
					id: generateUUID(),
					type: "text",
					name: "Captions",
				}),
				elements: captions,
			});
		}
	}

	const titles: TextElement[] = [];
	let titleEndFrame = 0;
	if (input.showTitle !== false) {
		titleEndFrame = Math.min(
			frameAt(DRAFT_STYLE.title.durationSec, fps),
			voiceFrames,
		);
		const title = plan.title.trim();
		if (titleEndFrame > 0) {
			titles.push(
				textElementAt({
					buildText,
					index: 0,
					text: title ? `${input.dayLabel}\n${title}` : input.dayLabel,
					startFrame: 0,
					endFrame: titleEndFrame,
					fps,
					name: "Title card",
					style: DRAFT_STYLE.title.style,
					canvasSize,
				}),
			);
		}
	}
	let overlayEndFrame = titleEndFrame;
	for (const [index, item] of [...plan.overlays]
		.sort((a, b) => a.atSec - b.atSec)
		.entries()) {
		const text = item.text.trim();
		const startFrame = Math.max(frameAt(item.atSec, fps), overlayEndFrame);
		const endFrame = Math.min(
			frameAt(item.atSec + item.durationSec, fps),
			voiceFrames,
		);
		if (!text || endFrame <= startFrame) continue;
		titles.push(
			textElementAt({
				buildText,
				index,
				text,
				startFrame,
				endFrame,
				fps,
				name: `Overlay ${index + 1}`,
				style: DRAFT_STYLE.overlay.style,
				canvasSize,
			}),
		);
		overlayEndFrame = endFrame;
	}
	if (titles.length > 0) {
		overlay.push({
			...buildEmptyTrack({ id: generateUUID(), type: "text", name: "Title" }),
			elements: titles,
		});
	}

	const moving =
		input.motion === false
			? shots
			: shots.map((shot, index) =>
					withMotion(shot, index % 2 === 0 ? "in" : "out"),
				);
	const mode = input.crossfades ?? "auto";
	const softCuts: number[] = [];
	for (let index = 1; index < planned.length; index++) {
		if (
			mode === "all" ||
			(mode === "auto" && wantsCrossfade(planned[index - 1], planned[index]))
		)
			softCuts.push(index);
	}

	return setCrossfades({
		tracks: {
			overlay,
			main: {
				...buildEmptyTrack({
					id: mainTrack.id,
					type: "video",
					name: mainTrack.name,
				}),
				elements: moving,
			},
			audio: [voiceTrack],
		},
		cuts: softCuts,
		fps,
	});
}

// ---------------------------------------------------------------- command

/** Swaps the active scene's tracks wholesale; undo puts the old ones back. */
export class ReplaceSceneTracksCommand extends Command {
	private saved: SceneTracks | null = null;

	constructor(
		private readonly editor: EditorCore,
		private readonly tracks: SceneTracks,
	) {
		super();
	}

	execute(): undefined {
		this.saved = this.editor.scenes.getActiveScene().tracks;
		this.editor.timeline.updateTracks(this.tracks);
		return undefined;
	}

	undo(): void {
		if (this.saved) this.editor.timeline.updateTracks(this.saved);
	}
}

/** True when the active scene has anything on it, so applying would replace work. */
export function timelineHasContent(editor: EditorCore): boolean {
	const { main, overlay, audio } = editor.scenes.getActiveScene().tracks;
	return [main, ...overlay, ...audio].some(
		(track) => track.elements.length > 0,
	);
}

/**
 * Applies the draft as one undoable step: canvas and frame rate, then the
 * tracks. Returns the tracks it set.
 */
export function applyDraftToTimeline({
	editor,
	input,
}: {
	editor: EditorCore;
	input: DraftTimelineInput;
}): SceneTracks {
	const current = editor.scenes.getActiveScene().tracks;
	const tracks = buildDraftTracks({
		input,
		mainTrack: { id: current.main.id, name: current.main.name },
	});
	editor.command.execute({
		command: new BatchCommand([
			new UpdateProjectSettingsCommand({
				canvasSize: input.canvasSize,
				canvasSizeMode: "preset",
				fps: input.fps ?? DRAFT_FPS,
			}),
			new ReplaceSceneTracksCommand(editor, tracks),
		]),
	});
	return tracks;
}

/**
 * A short fingerprint of what's on the tracks (timing, media, settings), to
 * tell whether the timeline still holds the draft exactly as it was laid out.
 */
export function tracksFingerprint(tracks: SceneTracks): string {
	const text = JSON.stringify(
		[tracks.main, ...tracks.overlay, ...tracks.audio].map((track) => [
			track.type,
			track.elements.map((element) => {
				const timed = element as TimelineElement;
				return [
					timed.id,
					timed.startTime,
					timed.duration,
					timed.trimStart,
					timed.trimEnd,
					"mediaId" in timed ? timed.mediaId : null,
					Object.entries(timed.params ?? {}).sort(([a], [b]) =>
						a.localeCompare(b),
					),
				];
			}),
		]),
	);
	// FNV-1a, 32 bit: plenty to spot a change.
	let hash = 0x811c9dc5;
	for (let index = 0; index < text.length; index++) {
		hash ^= text.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193);
	}
	return `${text.length}:${(hash >>> 0).toString(16)}`;
}

/** Every element in the tracks, for checks and tests. */
export function allElements(tracks: SceneTracks): TimelineElement[] {
	return [tracks.main, ...tracks.overlay, ...tracks.audio].flatMap(
		(track) => track.elements as TimelineElement[],
	);
}
