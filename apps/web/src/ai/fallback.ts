import { RENDER_CONSTRAINTS, TIME_EPSILON_SEC } from "./config";
import { gapCutPoints, isUsableSegment, round3, sortedWords } from "./cuts";
import type { ClipDescription, EditPlanOutput, Shot } from "./schemas";
import type { PlanContext } from "./validate";

/** Fallback shots aim for this length. */
const TARGET_SHOT_SEC = 2.5;
const SHOT_RANGE_SEC: [number, number] = [1.5, 3.5];

interface Window {
	startSec: number;
	endSec: number;
}

/** The parts of a clip worth showing: usable segments, else the whole clip. */
export function usableWindows(clip: ClipDescription): Window[] {
	const windows = clip.segments
		.filter(isUsableSegment)
		.map((segment) => ({
			startSec: Math.max(0, segment.startSec),
			endSec: Math.min(clip.durationSec, segment.endSec),
		}))
		.filter((window) => window.endSec - window.startSec > 0.2)
		.sort((a, b) => a.startSec - b.startSec);
	// Without usable segments, anything without a face; without that, anything.
	if (windows.length > 0) return windows;
	const faceless = clip.segments
		.filter((segment) => !segment.flags.faceVisible)
		.map((segment) => ({ startSec: segment.startSec, endSec: segment.endSec }));
	return faceless.length > 0
		? faceless
		: [{ startSec: 0, endSec: clip.durationSec }];
}

/**
 * Cut points every 1.5 to 3.5 s, on gaps between words where possible. No
 * shot is longer than `maxShot` (the longest clip), so every shot fits.
 */
function planCuts(context: PlanContext, maxShot: number): number[] {
	const duration = context.transcript.durationSec;
	const words = sortedWords(context.transcript.words);
	const gaps = gapCutPoints(words, duration);
	const [low, high] = SHOT_RANGE_SEC;
	const shotMax = Math.max(Math.min(high, maxShot), 0.1);
	const shotMin = Math.min(low, shotMax);
	const target = Math.min(TARGET_SHOT_SEC, shotMax);

	const minShot = RENDER_CONSTRAINTS.minShotSec;
	const cuts = [0];
	let t = 0;
	while (duration - t > shotMax + TIME_EPSILON_SEC) {
		const remaining = duration - t;
		// Never leave less than the minimum shot for what comes after.
		const latest = Math.min(t + shotMax, duration - minShot);
		const candidates = gaps.filter(
			(point) => point >= t + shotMin && point <= latest,
		);
		let next: number;
		if (candidates.length > 0) {
			next = candidates.reduce((best, point) =>
				Math.abs(point - (t + target)) < Math.abs(best - (t + target))
					? point
					: best,
			);
		} else if (remaining < shotMin + minShot) {
			// Too little left for a full shot and a minimum one: split it.
			next = t + remaining / 2;
		} else {
			next = Math.min(t + target, latest);
		}
		cuts.push(next);
		t = next;
	}
	cuts.push(duration);
	return cuts;
}

/**
 * A plan built without the model, so there is always a draft: clips in the
 * order they were added, cycled, cut every 1.5 to 3.5 s on gaps between
 * words. A clip whose unseen footage is too short for the shot is skipped,
 * so footage repeats only once nothing unseen is long enough.
 */
export function buildFallbackPlan(context: PlanContext): EditPlanOutput {
	const clips = context.catalog.filter((clip) => clip.durationSec > 0.2);
	if (clips.length === 0) {
		return { title: "", shots: [], overlays: [] };
	}
	const longestClip = Math.max(...clips.map((clip) => clip.durationSec));
	const cuts = planCuts(context, longestClip);
	// Footage not shown yet, per clip: starts as the usable windows.
	const fresh = new Map(
		clips.map((clip) => [clip.clipId, usableWindows(clip)]),
	);
	// Where to carry on once a clip's fresh footage has run out.
	const reuseAt = new Map<string, number>();
	const shots: Shot[] = [];

	let clipIndex = 0;
	for (let i = 0; i < cuts.length - 1; i++) {
		const length = cuts[i + 1] - cuts[i];
		let chosen: { index: number; sourceIn: number } | null = null;

		// The next clip in order that still has enough unseen footage.
		for (let step = 0; step < clips.length && !chosen; step++) {
			const index = (clipIndex + step) % clips.length;
			const windows = fresh.get(clips[index].clipId) ?? [];
			const window = windows.find(
				(w) => w.endSec - w.startSec >= length - TIME_EPSILON_SEC,
			);
			if (window) {
				chosen = { index, sourceIn: window.startSec };
				window.startSec += length;
			}
		}

		// Everything has been shown: reuse, cycling through each clip's
		// usable footage, with clips taken in order as before.
		if (!chosen) {
			for (let step = 0; step < clips.length && !chosen; step++) {
				const index = (clipIndex + step) % clips.length;
				const clip = clips[index];
				if (clip.durationSec < length - TIME_EPSILON_SEC) continue;
				const windows = usableWindows(clip);
				const at = reuseAt.get(clip.clipId) ?? windows[0].startSec;
				const window =
					windows.find(
						(w) =>
							at >= w.startSec - TIME_EPSILON_SEC &&
							w.endSec - at >= length - TIME_EPSILON_SEC,
					) ??
					windows.find(
						(w) =>
							w.startSec > at &&
							w.endSec - w.startSec >= length - TIME_EPSILON_SEC,
					) ??
					windows.find(
						(w) => w.endSec - w.startSec >= length - TIME_EPSILON_SEC,
					);
				const sourceIn = window
					? Math.max(
							window.startSec,
							window.endSec - at >= length && at >= window.startSec
								? at
								: window.startSec,
						)
					: 0;
				chosen = { index, sourceIn };
			}
		}
		// Only possible if every clip is shorter than the shot, which planCuts
		// rules out; kept so the loop can't fail.
		chosen ??= { index: clipIndex % clips.length, sourceIn: 0 };

		const clip = clips[chosen.index];
		const sourceIn = Math.max(
			0,
			Math.min(chosen.sourceIn, clip.durationSec - length),
		);
		reuseAt.set(clip.clipId, sourceIn + length);
		clipIndex = chosen.index + 1;

		shots.push({
			vStartSec: round3(cuts[i]),
			vEndSec: round3(cuts[i + 1]),
			clipId: clip.clipId,
			sourceInSec: round3(sourceIn),
			sourceOutSec: round3(sourceIn + length),
			matchType: "filler",
			reason: "Automatic fallback: clips in order, not matched to the words.",
		});
	}
	for (let i = 1; i < shots.length; i++) {
		shots[i].vStartSec = shots[i - 1].vEndSec;
	}
	return { title: "", shots, overlays: [] };
}
