/**
 * Softer editing for the draft: a slow zoom on each shot, and short
 * crossfades at chosen cuts. Pure functions on tracks, so the phone editor
 * can rebuild them after a tweak.
 *
 * A crossfade needs two pictures at once, so it lives on its own track above
 * the clips ("Transitions"): a short copy of the incoming shot that starts a
 * moment early and fades in, or, when that clip has no earlier footage, a
 * copy of the outgoing shot that runs on a moment and fades out. The clips on
 * the main track stay back to back, so moving a cut still works the same.
 */
import type { FrameRate } from "opencut-wasm";
import type { ScalarAnimationKey, ScalarChannel } from "@/animation/types";
import type {
	ImageElement,
	OverlayTrack,
	SceneTracks,
	VideoElement,
	VideoTrack,
} from "@/timeline";
import { buildEmptyTrack } from "@/timeline/placement/track-factory";
import { generateUUID } from "@/utils/id";
import { type MediaTime, roundMediaTime, TICKS_PER_SECOND } from "@/wasm";

type Shot = VideoElement | ImageElement;

export const TRANSITIONS = {
	/** Length of a crossfade. Shorter shots get a shorter one. */
	crossfadeSec: 0.35,
	/** A crossfade never takes more than this share of either shot. */
	maxShareOfShot: 0.3,
	/**
	 * Footage this close to a clip's end isn't used for a fade: phones often
	 * stop the picture a moment before the sound, and past the last frame the
	 * player holds a still.
	 */
	endMarginSec: 0.25,
	/** How far the slow zoom goes over one shot: 5% bigger or smaller. */
	zoom: 0.05,
	trackName: "Transitions",
} as const;

const CROSSFADE_NAME = /^Crossfade (\d+)$/;

function frameLength(fps: FrameRate): number {
	return (TICKS_PER_SECOND * fps.denominator) / fps.numerator;
}

function key(time: number, value: number): ScalarAnimationKey {
	return {
		id: generateUUID(),
		time: roundMediaTime({ time }) as MediaTime,
		value,
		segmentToNext: "linear",
		tangentMode: "auto",
	};
}

function ramp(from: number, to: number, duration: number): ScalarChannel {
	return { keys: [key(0, from), key(duration, to)] };
}

function baseScale(shot: Shot): number {
	return Number(shot.params["transform.scaleX"] ?? 1);
}

// ---------------------------------------------------------------- motion

export type MotionDirection = "in" | "out";

/** The zoom a shot has, read back from its keyframes, or null for none. */
export function motionOf(shot: Shot): MotionDirection | null {
	const channel = shot.animations?.["transform.scaleX"] as
		| ScalarChannel
		| undefined;
	const keys = channel?.keys;
	if (!keys || keys.length < 2) return null;
	const first = keys[0].value;
	const last = keys[keys.length - 1].value;
	if (Math.abs(last - first) < 1e-6) return null;
	return last > first ? "in" : "out";
}

/** Scale at the start and end of the shot for a slow zoom. */
function motionRange(
	scale: number,
	direction: MotionDirection,
): [number, number] {
	const big = scale * (1 + TRANSITIONS.zoom);
	return direction === "in" ? [scale, big] : [big, scale];
}

/** The shot's scale at its first and last frame, zoom included. */
function scaleAtEdges(shot: Shot): [number, number] {
	const direction = motionOf(shot);
	const scale = baseScale(shot);
	return direction ? motionRange(scale, direction) : [scale, scale];
}

/**
 * Gives a shot a slow zoom over its whole length, or none. Other keyframes
 * on the shot are kept.
 */
export function withMotion(
	shot: Shot,
	direction: MotionDirection | null,
): Shot {
	const animations = { ...(shot.animations ?? {}) };
	delete animations["transform.scaleX"];
	delete animations["transform.scaleY"];
	if (direction) {
		const [from, to] = motionRange(baseScale(shot), direction);
		animations["transform.scaleX"] = ramp(from, to, shot.duration);
		animations["transform.scaleY"] = ramp(from, to, shot.duration);
	}
	return { ...shot, animations } as Shot;
}

/** Re-fits each shot's zoom to its current length and scale. */
export function refreshMotion(shots: Shot[]): Shot[] {
	return shots.map((shot) => {
		const direction = motionOf(shot);
		if (!direction) return shot;
		const keys = (shot.animations?.["transform.scaleX"] as ScalarChannel).keys;
		const [from, to] = motionRange(baseScale(shot), direction);
		const fits =
			keys[keys.length - 1].time === shot.duration &&
			Math.abs(keys[0].value - from) < 1e-9 &&
			Math.abs(keys[keys.length - 1].value - to) < 1e-9;
		// Unchanged shots stay the same object, so nothing re-renders.
		return fits ? shot : withMotion(shot, direction);
	});
}

// ---------------------------------------------------------------- crossfades

/** Cuts that have a crossfade, by the index of the shot after the cut. */
export function crossfadeCuts(tracks: SceneTracks): Set<number> {
	const track = transitionsTrack(tracks);
	const cuts = new Set<number>();
	for (const element of track?.elements ?? []) {
		const match = CROSSFADE_NAME.exec(element.name);
		if (match) cuts.add(Number(match[1]));
	}
	return cuts;
}

function transitionsTrack(tracks: SceneTracks): VideoTrack | undefined {
	return tracks.overlay.find(
		(track): track is VideoTrack =>
			track.type === "video" && track.name === TRANSITIONS.trackName,
	);
}

/**
 * The crossfade into shot `index` (from the shot before it), or null when
 * neither clip has a moment of footage to spare or the shots are too short.
 */
export function buildCrossfade({
	shots,
	index,
	fps,
}: {
	shots: Shot[];
	index: number;
	fps: FrameRate;
}): Shot | null {
	const outgoing = shots[index - 1];
	const incoming = shots[index];
	if (!outgoing || !incoming) return null;
	// Two parts of one clip can't be on screen together: the player decodes
	// each clip at one point in time, so one of them would freeze.
	if (outgoing.mediaId === incoming.mediaId) return null;
	const frame = frameLength(fps);
	const limit = Math.min(
		TRANSITIONS.crossfadeSec * TICKS_PER_SECOND,
		outgoing.duration * TRANSITIONS.maxShareOfShot,
		incoming.duration * TRANSITIONS.maxShareOfShot,
	);
	const frames = Math.floor(limit / frame + 1e-6);
	if (frames < 3) return null;
	const length = roundMediaTime({ time: frames * frame });
	const name = `Crossfade ${index}`;

	// Preferred: the incoming shot starts early and fades in.
	const spareBefore =
		incoming.type === "image" ? Number.POSITIVE_INFINITY : incoming.trimStart;
	if (spareBefore >= length) {
		const scale = scaleAtEdges(incoming)[0];
		return {
			...incoming,
			id: generateUUID(),
			name,
			startTime: roundMediaTime({ time: incoming.startTime - length }),
			duration: length,
			...(incoming.type === "video"
				? {
						trimStart: roundMediaTime({ time: incoming.trimStart - length }),
						trimEnd: roundMediaTime({
							time: incoming.trimEnd + incoming.duration,
						}),
					}
				: {}),
			params: {
				...incoming.params,
				"transform.scaleX": scale,
				"transform.scaleY": scale,
			},
			animations: { opacity: ramp(0, 1, length) },
		} as Shot;
	}

	// Else the outgoing shot runs on a moment and fades out.
	const spareAfter =
		outgoing.type === "image"
			? Number.POSITIVE_INFINITY
			: outgoing.trimEnd - TRANSITIONS.endMarginSec * TICKS_PER_SECOND;
	if (spareAfter >= length) {
		const scale = scaleAtEdges(outgoing)[1];
		return {
			...outgoing,
			id: generateUUID(),
			name,
			startTime: roundMediaTime({
				time: outgoing.startTime + outgoing.duration,
			}),
			duration: length,
			...(outgoing.type === "video"
				? {
						trimStart: roundMediaTime({
							time: outgoing.trimStart + outgoing.duration,
						}),
						trimEnd: roundMediaTime({ time: outgoing.trimEnd - length }),
					}
				: {}),
			params: {
				...outgoing.params,
				"transform.scaleX": scale,
				"transform.scaleY": scale,
			},
			animations: { opacity: ramp(1, 0, length) },
		} as Shot;
	}
	return null;
}

/**
 * Sets which cuts crossfade, rebuilding the Transitions track from the shots
 * as they are now. The track goes when no cut crossfades. It sits just above
 * the clips, under captions and titles.
 */
export function setCrossfades({
	tracks,
	cuts,
	fps,
}: {
	tracks: SceneTracks;
	/** Indexes of the shots that fade in from the shot before. */
	cuts: Iterable<number>;
	fps: FrameRate;
}): SceneTracks {
	const shots = tracks.main.elements;
	const elements: Shot[] = [];
	for (const index of [...new Set(cuts)].sort((a, b) => a - b)) {
		const fade = buildCrossfade({ shots, index, fps });
		if (fade) elements.push(fade);
	}
	const existing = transitionsTrack(tracks);
	const others = tracks.overlay.filter((track) => track !== existing);
	if (elements.length === 0) return { ...tracks, overlay: others };
	const track: VideoTrack = {
		...(existing ??
			buildEmptyTrack({
				id: generateUUID(),
				type: "video",
				name: TRANSITIONS.trackName,
			})),
		elements,
	} as VideoTrack;
	const overlay: OverlayTrack[] = [...others, track];
	return { ...tracks, overlay };
}

/**
 * After the shots change (a swap, a moved cut): zooms re-fitted and the same
 * cuts' crossfades rebuilt, so nothing is left out of step.
 */
export function refreshTransitions({
	tracks,
	fps,
}: {
	tracks: SceneTracks;
	fps: FrameRate;
}): SceneTracks {
	const refreshed = {
		...tracks,
		main: { ...tracks.main, elements: refreshMotion(tracks.main.elements) },
	};
	return setCrossfades({
		tracks: refreshed,
		cuts: crossfadeCuts(tracks),
		fps,
	});
}
