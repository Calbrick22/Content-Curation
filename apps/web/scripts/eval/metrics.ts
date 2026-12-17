import { PACING_RANGE_SEC } from "@/ai/config";
import { faceSecondsIn, isUsableSegment } from "@/ai/cuts";
import type {
	ClipDescription,
	EditPlanOutput,
	TimedTranscript,
} from "@/ai/schemas";
import { errorsOnly, validateEditPlan } from "@/ai/validate";

export interface SentenceResult {
	text: string;
	shown: string | null;
	acceptable: string[];
	ok: boolean;
}

export interface DayScores {
	/** Coverage validity: no error-level issues. Must be true for every plan. */
	valid: boolean;
	errors: string[];
	sentences: SentenceResult[];
	matched: number;
	/** Shots between 1.2 and 4 s. */
	paced: number;
	/** Shots that reuse footage while unused usable footage remained. */
	prematureReuse: number;
	shots: number;
	faceSeconds: number;
	meanShotSec: number;
}

interface Interval {
	start: number;
	end: number;
}

function overlap(a: Interval, b: Interval): number {
	return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
}

/** The clip on screen for most of a stretch of the voiceover. */
export function clipShownDuring(
	plan: EditPlanOutput,
	span: Interval,
): string | null {
	const time = new Map<string, number>();
	for (const shot of plan.shots) {
		const t = overlap(span, { start: shot.vStartSec, end: shot.vEndSec });
		if (t > 0) time.set(shot.clipId, (time.get(shot.clipId) ?? 0) + t);
	}
	let best: string | null = null;
	let bestTime = 0;
	for (const [clipId, t] of time) {
		if (t > bestTime) {
			best = clipId;
			bestTime = t;
		}
	}
	return best;
}

/** Parts of `window` not covered by any of `used`, in order. */
function uncovered(window: Interval, used: Interval[]): Interval[] {
	const pieces: Interval[] = [];
	let t = window.start;
	for (const u of [...used].sort((a, b) => a.start - b.start)) {
		if (u.end <= t || u.start >= window.end) continue;
		if (u.start > t)
			pieces.push({ start: t, end: Math.min(u.start, window.end) });
		t = Math.max(t, u.end);
	}
	if (t < window.end) pieces.push({ start: t, end: window.end });
	return pieces;
}

/**
 * Variety: a shot counts against it when it shows footage already shown
 * (more than 0.25 s of overlap) while some clip still had an unshown, usable
 * stretch long enough for that shot.
 */
export function prematureReuseCount(
	plan: EditPlanOutput,
	catalog: ClipDescription[],
): number {
	const used = new Map<string, Interval[]>();
	const usable = new Map<string, Interval[]>(
		catalog.map((clip) => [
			clip.clipId,
			clip.segments
				.filter(isUsableSegment)
				.map((s) => ({ start: s.startSec, end: s.endSec })),
		]),
	);
	const longestUnshown = () => {
		let longest = 0;
		for (const [clipId, windows] of usable) {
			for (const window of windows) {
				for (const piece of uncovered(window, used.get(clipId) ?? [])) {
					longest = Math.max(longest, piece.end - piece.start);
				}
			}
		}
		return longest;
	};
	let premature = 0;
	for (const shot of [...plan.shots].sort(
		(a, b) => a.vStartSec - b.vStartSec,
	)) {
		if (!usable.has(shot.clipId)) continue;
		const window = { start: shot.sourceInSec, end: shot.sourceOutSec };
		const shown = used.get(shot.clipId) ?? [];
		const reused = shown.reduce((sum, u) => sum + overlap(u, window), 0) > 0.25;
		if (reused && longestUnshown() >= window.end - window.start - 0.05)
			premature++;
		used.set(shot.clipId, [...shown, window]);
	}
	return premature;
}

export function scorePlan({
	plan,
	transcript,
	catalog,
	sentences,
	sentenceSpans,
}: {
	plan: EditPlanOutput;
	transcript: TimedTranscript;
	/** The catalog the planner saw, for footage flags. */
	catalog: ClipDescription[];
	sentences: Array<{ text: string; acceptable: string[] }>;
	sentenceSpans: Interval[];
}): DayScores {
	const errors = errorsOnly(
		validateEditPlan(plan, { transcript, catalog }),
	).map((e) => e.message);
	const results: SentenceResult[] = sentences.map((sentence, index) => {
		const shown = clipShownDuring(plan, sentenceSpans[index]);
		return {
			text: sentence.text,
			shown,
			acceptable: sentence.acceptable,
			ok: shown !== null && sentence.acceptable.includes(shown),
		};
	});
	const [low, high] = PACING_RANGE_SEC;
	const lengths = plan.shots.map((shot) => shot.vEndSec - shot.vStartSec);
	const clips = new Map(catalog.map((clip) => [clip.clipId, clip]));
	return {
		valid: errors.length === 0,
		errors,
		sentences: results,
		matched: results.filter((r) => r.ok).length,
		paced: lengths.filter((l) => l >= low - 0.005 && l <= high + 0.005).length,
		prematureReuse: prematureReuseCount(plan, catalog),
		shots: plan.shots.length,
		faceSeconds: plan.shots.reduce((sum, shot) => {
			const clip = clips.get(shot.clipId);
			return (
				sum +
				(clip ? faceSecondsIn(clip, shot.sourceInSec, shot.sourceOutSec) : 0)
			);
		}, 0),
		meanShotSec: lengths.length
			? lengths.reduce((a, b) => a + b, 0) / lengths.length
			: 0,
	};
}
