import { LOCAL_PLANNER, RENDER_CONSTRAINTS, TIME_EPSILON_SEC } from "../config";
import { groupSentences, round3, type Sentence, sortedWords } from "../cuts";
import { usableWindows } from "../fallback";
import type { EditPlanOutput, MatchType, Shot, TimedWord } from "../schemas";
import type { PlanContext } from "../validate";
import {
	type ClipEmbeddings,
	type SentenceFit,
	smoothShares,
} from "./matching";

/*
 * Builds an edit from on-device match scores, with no AI service: the
 * voiceover is cut on pauses, each stretch shows the clip that fits what is
 * being said, and footage isn't repeated while there's unseen footage that
 * fits about as well.
 *
 * Where no clip clearly fits, meaning gives way to flow: longer shots, each
 * clip played on from where it stopped, and no clip straight back after
 * itself. A clip that follows itself carries on from where it stopped, so
 * the two shots join into one instead of jumping.
 */

/** What the planner decided for one sentence, for the draft card. */
export interface SentenceNote {
	text: string;
	startSec: number;
	endSec: number;
	clipId: string | null;
	/** The chosen clip's share of the match, 0 to 1. */
	share: number;
	unsure: boolean;
}

export interface LocalPlanResult {
	plan: EditPlanOutput;
	notes: SentenceNote[];
}

interface Span {
	start: number;
	end: number;
	sentences: Sentence[];
	shares: Map<string, number>;
	unsure: boolean;
	/** Per clip, how well each frame fits what's said in this span. */
	frameFit: Map<string, number[]>;
}

interface Window {
	startSec: number;
	endSec: number;
}

/** The sentences, as groupSentences finds them in the transcript. */
export function transcriptSentences(context: PlanContext): Sentence[] {
	return groupSentences(sortedWords(context.transcript.words));
}

/**
 * Stretches of the voiceover, one per sentence, cut in the middle of the
 * pause between sentences. Silence before the first and after the last
 * sentence goes to them. Stretches too short to hold a shot join a neighbour.
 */
function sentenceSpans(
	sentences: Sentence[],
	fits: SentenceFit[],
	clips: ClipEmbeddings[],
	durationSec: number,
): Span[] {
	const shares = smoothShares(fits, LOCAL_PLANNER.neighbourWeight);
	const spans: Span[] = sentences.map((sentence, index) => {
		const next = sentences[index + 1];
		const previous = sentences[index - 1];
		const frameFit = new Map(
			fits[index].fits.map((fit) => [fit.clipId, fit.frameSimilarity]),
		);
		return {
			start: previous ? (previous.end + sentence.start) / 2 : 0,
			end: next ? (sentence.end + next.start) / 2 : durationSec,
			sentences: [sentence],
			shares: shares[index],
			unsure: fits[index].unsure,
			frameFit,
		};
	});

	const merge = (into: Span, from: Span) => {
		const a = into.end - into.start;
		const b = from.end - from.start;
		for (const clip of clips) {
			const mixed =
				((into.shares.get(clip.clipId) ?? 0) * a +
					(from.shares.get(clip.clipId) ?? 0) * b) /
				(a + b);
			into.shares.set(clip.clipId, mixed);
			const x = into.frameFit.get(clip.clipId) ?? [];
			const y = from.frameFit.get(clip.clipId) ?? [];
			into.frameFit.set(
				clip.clipId,
				x.map((value, i) => (value * a + (y[i] ?? value) * b) / (a + b)),
			);
		}
		into.start = Math.min(into.start, from.start);
		into.end = Math.max(into.end, from.end);
		into.sentences = [...into.sentences, ...from.sentences].sort(
			(p, q) => p.start - q.start,
		);
		into.unsure = into.unsure && from.unsure;
	};

	let index = 0;
	while (index < spans.length && spans.length > 1) {
		const span = spans[index];
		if (span.end - span.start >= LOCAL_PLANNER.minSpanSec) {
			index++;
			continue;
		}
		// Join the shorter neighbour, so stretches stay even.
		const previous = spans[index - 1];
		const next = spans[index + 1];
		const target =
			previous &&
			(!next || previous.end - previous.start <= next.end - next.start)
				? previous
				: next;
		merge(target, span);
		spans.splice(index, 1);
		if (target === previous) index--;
		index = Math.max(0, index);
	}
	return spans;
}

/** A place the voiceover can be cut: between two words. */
export interface CutPoint {
	timeSec: number;
	/** Silence between the words, in seconds. */
	pauseSec: number;
}

/** Pacing for one stretch: shot lengths and how far a cut may move. */
interface Pacing {
	targetShotSec: number;
	shotRangeSec: [number, number];
	snapToGapSec: number;
}

/** A comma or similar reads as a pause even when the words run together. */
const CLAUSE_END = /[,;:\u2014-]["')\]]*$/;

/**
 * Every place a cut can go, with how long the pause there is. A comma counts
 * as a short pause, so a cut lands between phrases rather than inside one.
 */
export function cutPoints(words: TimedWord[], durationSec: number): CutPoint[] {
	const points: CutPoint[] = [
		{ timeSec: 0, pauseSec: 1 },
		{ timeSec: durationSec, pauseSec: 1 },
	];
	for (let index = 0; index < words.length - 1; index++) {
		const word = words[index];
		const next = words[index + 1];
		const pause = Math.max(0, next.start - word.end);
		points.push({
			timeSec: (word.end + next.start) / 2,
			pauseSec: pause + (CLAUSE_END.test(word.text.trim()) ? 0.15 : 0),
		});
	}
	const last = words[words.length - 1];
	if (last && last.end < durationSec) {
		points.push({ timeSec: last.end, pauseSec: durationSec - last.end });
	}
	return points
		.filter((point) => point.timeSec >= 0 && point.timeSec <= durationSec)
		.sort((a, b) => a.timeSec - b.timeSec);
}

/**
 * Cut points inside one stretch, on gaps between words, each shot within the
 * pacing's range where the words allow. Near each ideal cut, the longest
 * pause wins unless it is much further away.
 */
function cutSpan(
	start: number,
	end: number,
	points: CutPoint[],
	shotMax: number,
	pacing: Pacing,
): number[] {
	const [low, high] = pacing.shotRangeSec;
	const max = Math.max(Math.min(high, shotMax), 0.1);
	const min = Math.min(low, max);
	const length = end - start;
	if (length <= max + TIME_EPSILON_SEC) return [start, end];

	// Even shots near the target length, then each cut moved to a nearby gap.
	const count = Math.max(
		Math.ceil(length / max),
		Math.round(length / pacing.targetShotSec),
	);
	const cuts = [start];
	const minShot = RENDER_CONSTRAINTS.minShotSec;
	for (let k = 1; k < count; k++) {
		const previous = cuts[cuts.length - 1];
		// Spread what's left evenly, so one long pause early on doesn't
		// squeeze the shots after it.
		const ideal = previous + (end - previous) / (count - k + 1);
		const earliest = previous + Math.min(min, (end - previous) / 2);
		const latest = Math.min(previous + max, end - minShot);
		if (latest <= earliest) break;
		let best: CutPoint | null = null;
		let bestScore = Number.NEGATIVE_INFINITY;
		for (const point of points) {
			if (point.timeSec < earliest || point.timeSec > latest) continue;
			const distance = Math.abs(point.timeSec - ideal);
			if (distance > pacing.snapToGapSec) continue;
			const score =
				Math.min(point.pauseSec, 1) * LOCAL_PLANNER.pauseWeight - distance;
			if (score > bestScore) {
				bestScore = score;
				best = point;
			}
		}
		cuts.push(
			best ? best.timeSec : Math.min(Math.max(ideal, earliest), latest),
		);
	}
	// The last shot must fit too; if not, add a cut in the middle of it.
	while (end - cuts[cuts.length - 1] > max + TIME_EPSILON_SEC) {
		const previous = cuts[cuts.length - 1];
		cuts.push(previous + (end - previous) / 2);
	}
	cuts.push(end);
	return cuts;
}

/** Removes [from, to] from a list of windows. */
function takeFrom(windows: Window[], from: number, to: number): Window[] {
	const out: Window[] = [];
	for (const window of windows) {
		if (to <= window.startSec || from >= window.endSec) {
			out.push(window);
			continue;
		}
		if (from - window.startSec > 0.2)
			out.push({ startSec: window.startSec, endSec: from });
		if (window.endSec - to > 0.2)
			out.push({ startSec: to, endSec: window.endSec });
	}
	return out;
}

/**
 * Where in the clip to take `length` seconds: centred on the frame that fits
 * best, inside one of `windows`. Null if no window is long enough.
 */
function placeIn(
	windows: Window[],
	length: number,
	clip: ClipEmbeddings,
	frameFit: number[],
): number | null {
	let bestIn: number | null = null;
	let bestFit = Number.NEGATIVE_INFINITY;
	for (const window of windows) {
		if (window.endSec - window.startSec < length - TIME_EPSILON_SEC) continue;
		const latest = window.endSec - length;
		// A window with no sampled frame inside still counts, at its start.
		if (bestIn === null) bestIn = window.startSec;
		for (const [index, frame] of clip.frames.entries()) {
			if (
				frame.timeSec < window.startSec - TIME_EPSILON_SEC ||
				frame.timeSec > window.endSec + TIME_EPSILON_SEC
			)
				continue;
			const fit = frameFit[index] ?? 0;
			if (fit > bestFit) {
				bestFit = fit;
				let sourceIn = Math.min(
					Math.max(frame.timeSec - length / 2, window.startSec),
					latest,
				);
				// Don't leave a sliver of unseen footage too short for a later
				// shot: start at the window's edge instead.
				const keep = LOCAL_PLANNER.shotRangeSec[0];
				if (sourceIn - window.startSec < keep) sourceIn = window.startSec;
				else if (window.endSec - (sourceIn + length) < keep) sourceIn = latest;
				bestIn = sourceIn;
			}
		}
	}
	return bestIn;
}

export function buildLocalPlan({
	context,
	clips,
	fits,
}: {
	context: PlanContext;
	clips: ClipEmbeddings[];
	/** One per sentence from transcriptSentences(context). */
	fits: SentenceFit[];
}): LocalPlanResult | null {
	const sentences = transcriptSentences(context);
	const catalog = new Map(context.catalog.map((clip) => [clip.clipId, clip]));
	const usable = clips.filter(
		(clip) => clip.durationSec > 0.2 && catalog.has(clip.clipId),
	);
	if (
		sentences.length === 0 ||
		fits.length !== sentences.length ||
		usable.length === 0
	) {
		return null;
	}

	const duration = context.transcript.durationSec;
	const points = cutPoints(sortedWords(context.transcript.words), duration);
	const longestClip = Math.max(...usable.map((clip) => clip.durationSec));
	// Flow shots stay short enough for most clips to fill one.
	const lengths = usable.map((clip) => clip.durationSec).sort((a, b) => a - b);
	const medianClip = lengths[Math.floor((lengths.length - 1) / 2)];
	const flowMax = Math.max(
		LOCAL_PLANNER.flow.shotRangeSec[0],
		Math.min(LOCAL_PLANNER.flow.shotRangeSec[1], medianClip),
	);
	const spans = sentenceSpans(sentences, fits, usable, duration);
	const order = new Map(
		context.catalog.map((clip, index) => [clip.clipId, index]),
	);

	const fresh = new Map(
		usable.map((clip) => {
			const description = catalog.get(clip.clipId);
			return [
				clip.clipId,
				description
					? usableWindows(description)
					: [{ startSec: 0, endSec: clip.durationSec }],
			];
		}),
	);
	const freshTotal = new Map(
		usable.map((clip) => [
			clip.clipId,
			totalLength(fresh.get(clip.clipId) ?? []),
		]),
	);
	/** Where each clip last stopped, to carry on from there. */
	const cursor = new Map<string, number>();
	const shots: Shot[] = [];
	const notes: SentenceNote[] = [];

	for (let spanIndex = 0; spanIndex < spans.length; spanIndex++) {
		const span = spans[spanIndex];
		if (span.unsure) {
			// Unsure stretches next to each other are cut as one, for flow.
			const group = [span];
			while (spans[spanIndex + 1]?.unsure) group.push(spans[++spanIndex]);
			// Clips that clearly fit a later sentence are kept for it.
			const reserved = new Set(
				spans
					.slice(spanIndex + 1)
					.filter((later) => !later.unsure)
					.map((later) => topClipOf(later))
					.filter((id): id is string => id !== null),
			);
			planFlowStretch({
				spans: group,
				reserved,
				clips: usable,
				points,
				flowMax,
				order,
				fresh,
				freshTotal,
				cursor,
				shots,
			});
			for (const member of group) {
				const text = member.sentences.map((s) => s.text).join(" ");
				const middle = (member.start + member.end) / 2;
				const onScreen =
					shots.find(
						(shot) => shot.vStartSec <= middle && shot.vEndSec > middle,
					)?.clipId ?? null;
				notes.push({
					text,
					startSec: round3(member.start),
					endSec: round3(member.end),
					clipId: onScreen,
					share: round3(member.shares.get(onScreen ?? "") ?? 0),
					unsure: true,
				});
			}
			continue;
		}
		const cuts = cutSpan(
			span.start,
			span.end,
			points,
			longestClip,
			LOCAL_PLANNER,
		);
		const ranked = [...span.shares.entries()].sort((a, b) => b[1] - a[1]);
		const topClip = ranked[0]?.[0] ?? null;
		const text = span.sentences.map((s) => s.text).join(" ");
		let spanClip: string | null = null;

		for (let i = 0; i < cuts.length - 1; i++) {
			const length = cuts[i + 1] - cuts[i];
			const previous = shots[shots.length - 1];
			let choice: {
				clip: ClipEmbeddings;
				value: number;
				sourceIn: number;
				isFresh: boolean;
			} | null = null;

			for (const clip of usable) {
				if (clip.durationSec < length - TIME_EPSILON_SEC) continue;
				const share = span.shares.get(clip.clipId) ?? 0;
				const windows = fresh.get(clip.clipId) ?? [];
				const followsItself = previous?.clipId === clip.clipId;

				// A clip right after itself carries on where it stopped, if the
				// joined shot isn't too long; otherwise it would jump.
				const run = followsItself ? runLength(shots, clip.clipId) : 0;
				const carryOn =
					followsItself &&
					run + length <= LOCAL_PLANNER.maxRunSec + TIME_EPSILON_SEC &&
					previous.sourceOutSec + length <= clip.durationSec + TIME_EPSILON_SEC
						? previous.sourceOutSec
						: null;

				// When it can't carry on, skip ahead so the cut reads as time
				// passing rather than a stutter.
				const jumpSkip = 1.5;
				const searchIn =
					followsItself && carryOn === null
						? takeFrom(
								windows,
								previous.sourceOutSec,
								previous.sourceOutSec + jumpSkip,
							)
						: windows;
				let sourceIn: number | null = carryOn;
				let isFresh =
					carryOn !== null && covers(windows, carryOn, carryOn + length);
				if (sourceIn === null) {
					const freshIn = placeIn(
						searchIn,
						length,
						clip,
						span.frameFit.get(clip.clipId) ?? [],
					);
					isFresh = freshIn !== null;
					sourceIn =
						freshIn ??
						placeIn(
							[{ startSec: 0, endSec: clip.durationSec }],
							length,
							clip,
							span.frameFit.get(clip.clipId) ?? [],
						) ??
						0;
				}

				const jumps = followsItself && carryOn === null;
				// Straight after itself with footage already seen would replay
				// what was just on screen: a stutter, never worth it.
				const stutters = jumps && !isFresh;
				const value =
					share -
					(isFresh ? 0 : LOCAL_PLANNER.reusePenalty) -
					(followsItself
						? stutters
							? 1
							: jumps
								? LOCAL_PLANNER.jumpCutPenalty
								: LOCAL_PLANNER.repeatPenalty
						: 0);
				if (!choice || value > choice.value) {
					choice = { clip, value, sourceIn, isFresh };
				}
			}
			if (!choice) return null;

			const { clip, sourceIn } = choice;
			const sourceOut = sourceIn + length;
			fresh.set(
				clip.clipId,
				takeFrom(fresh.get(clip.clipId) ?? [], sourceIn, sourceOut),
			);
			cursor.set(clip.clipId, sourceOut);
			spanClip ??= clip.clipId;
			const share = span.shares.get(clip.clipId) ?? 0;
			const matchType: MatchType =
				clip.clipId === topClip ? "literal" : "thematic";
			shots.push({
				vStartSec: round3(cuts[i]),
				vEndSec: round3(cuts[i + 1]),
				clipId: clip.clipId,
				sourceInSec: round3(sourceIn),
				sourceOutSec: round3(sourceOut),
				matchType,
				reason: `On-device match ${Math.round(share * 100)}% for "${shorten(text)}".`,
			});
		}

		notes.push({
			text,
			startSec: round3(span.start),
			endSec: round3(span.end),
			clipId: spanClip,
			share: round3(span.shares.get(spanClip ?? "") ?? 0),
			unsure: false,
		});
	}

	for (let i = 1; i < shots.length; i++) {
		shots[i].vStartSec = shots[i - 1].vEndSec;
	}
	return {
		plan: { title: "", shots: joinContinuousShots(shots), overlays: [] },
		notes,
	};
}

interface FlowState {
	spans: Span[];
	reserved: Set<string>;
	clips: ClipEmbeddings[];
	points: CutPoint[];
	flowMax: number;
	order: Map<string, number>;
	fresh: Map<string, Window[]>;
	freshTotal: Map<string, number>;
	cursor: Map<string, number>;
	shots: Shot[];
}

/**
 * Plans a stretch where no clip clearly fits. Clip first, then length: the
 * next clip is the one with the most unseen footage that wasn't just on
 * screen, and its shot ends on the best pause its footage can reach.
 */
function planFlowStretch(state: FlowState): void {
	const {
		spans,
		reserved,
		clips,
		points,
		flowMax,
		order,
		fresh,
		freshTotal,
		cursor,
	} = state;
	const { shots } = state;
	const flow = LOCAL_PLANNER.flow;
	const end = spans[spans.length - 1].end;
	let t = spans[0].start;
	const text = shorten(
		spans.map((span) => span.sentences.map((s) => s.text).join(" ")).join(" "),
	);

	while (end - t > TIME_EPSILON_SEC) {
		const span =
			spans.find((s) => t >= s.start - TIME_EPSILON_SEC && t < s.end) ??
			spans[spans.length - 1];
		const remaining = end - t;
		const need = Math.min(flow.shotRangeSec[0], remaining);
		const previous = shots[shots.length - 1];
		const beforePrevious = shots[shots.length - 2];

		let choice: {
			clip: ClipEmbeddings;
			value: number;
			sourceIn: number;
			available: number;
			isFresh: boolean;
		} | null = null;
		for (const clip of clips) {
			const windows = fresh.get(clip.clipId) ?? [];
			const at = cursor.get(clip.clipId) ?? 0;
			const unseen = freshFrom(windows, at, need);
			let sourceIn: number;
			let available: number;
			if (unseen) {
				sourceIn = unseen.from;
				available = unseen.length;
			} else {
				sourceIn = reuseFrom(at, need, clip.durationSec);
				available = clip.durationSec - sourceIn;
			}
			// Too short to hold a shot here at all.
			if (available < Math.min(need, RENDER_CONSTRAINTS.minShotSec * 2))
				continue;
			const total = freshTotal.get(clip.clipId) ?? 0;
			const used = total > 0 ? 1 - totalLength(windows) / total : 1;
			const share = span.shares.get(clip.clipId) ?? 0;
			const value =
				share * flow.shareWeight +
				(unseen ? flow.freshBonus : 0) -
				used * flow.usedPenalty -
				(previous?.clipId === clip.clipId ? 1 : 0) -
				(beforePrevious?.clipId === clip.clipId ? flow.returnPenalty : 0) -
				(reserved.has(clip.clipId) ? flow.reservePenalty : 0) -
				// A clip that can't fill a normal shot is a last resort.
				(available < need - TIME_EPSILON_SEC ? 0.2 : 0) -
				// Ties go to the clip filmed first.
				(order.get(clip.clipId) ?? 0) * 1e-4;
			if (!choice || value > choice.value) {
				choice = { clip, value, sourceIn, available, isFresh: !!unseen };
			}
		}
		if (!choice) {
			// Nothing can fill it: stretch the last shot if it has footage left.
			if (previous) previous.vEndSec = round3(end);
			break;
		}

		const cut = flowCut(t, end, Math.min(flowMax, choice.available), points);
		const { clip, sourceIn } = choice;
		const length = cut - t;
		const sourceOut = sourceIn + length;
		fresh.set(
			clip.clipId,
			takeFrom(fresh.get(clip.clipId) ?? [], sourceIn, sourceOut),
		);
		cursor.set(clip.clipId, sourceOut);
		shots.push({
			vStartSec: round3(t),
			vEndSec: round3(cut),
			clipId: clip.clipId,
			sourceInSec: round3(sourceIn),
			sourceOutSec: round3(sourceOut),
			matchType: "filler",
			reason: `Keeps the video moving: no clip clearly shows "${text}".`,
		});
		t = cut;
	}
}

/** Where a flow shot starting at `t` ends: on a pause, near the target. */
function flowCut(
	t: number,
	end: number,
	longest: number,
	points: CutPoint[],
): number {
	const flow = LOCAL_PLANNER.flow;
	const remaining = end - t;
	const hi = Math.min(longest, remaining);
	if (remaining <= hi + TIME_EPSILON_SEC) return end;
	const lo = Math.min(flow.shotRangeSec[0], hi);
	// Don't leave a stub: if a full shot would leave less than a short one,
	// split what's left in two.
	let ideal = t + Math.min(flow.targetShotSec, hi);
	if (end - ideal < lo) ideal = t + Math.min(remaining / 2, hi);
	let best: CutPoint | null = null;
	let bestScore = Number.NEGATIVE_INFINITY;
	for (const point of points) {
		if (point.timeSec < t + lo - TIME_EPSILON_SEC) continue;
		if (point.timeSec > t + hi + TIME_EPSILON_SEC) break;
		if (end - point.timeSec < RENDER_CONSTRAINTS.minShotSec) continue;
		const distance = Math.abs(point.timeSec - ideal);
		if (distance > flow.snapToGapSec) continue;
		const score =
			Math.min(point.pauseSec, 1) * LOCAL_PLANNER.pauseWeight - distance;
		if (score > bestScore) {
			bestScore = score;
			best = point;
		}
	}
	return best ? best.timeSec : Math.min(Math.max(ideal, t + lo), t + hi);
}

/**
 * Unseen footage to play next, in filmed order: on from `cursor` if at least
 * `need` seconds are there, else the longest unseen window that has them.
 */
function freshFrom(
	windows: Window[],
	cursor: number,
	need: number,
): { from: number; length: number } | null {
	const sorted = [...windows].sort((a, b) => a.startSec - b.startSec);
	for (const window of sorted) {
		const from = Math.max(window.startSec, cursor);
		if (window.endSec - from >= need - TIME_EPSILON_SEC)
			return { from, length: window.endSec - from };
	}
	let best: { from: number; length: number } | null = null;
	for (const window of sorted) {
		const length = window.endSec - window.startSec;
		if (length >= need - TIME_EPSILON_SEC && (!best || length > best.length))
			best = { from: window.startSec, length };
	}
	return best;
}

function topClipOf(span: Span): string | null {
	let best: string | null = null;
	let bestShare = Number.NEGATIVE_INFINITY;
	for (const [clipId, share] of span.shares) {
		if (share > bestShare) {
			bestShare = share;
			best = clipId;
		}
	}
	return best;
}

function totalLength(windows: Window[]): number {
	return windows.reduce((sum, w) => sum + (w.endSec - w.startSec), 0);
}

/** True when [from, to] lies inside one window. */
function covers(windows: Window[], from: number, to: number): boolean {
	return windows.some(
		(w) =>
			w.startSec <= from + TIME_EPSILON_SEC &&
			w.endSec >= to - TIME_EPSILON_SEC,
	);
}

/** Footage seen before, played on from where the clip last stopped. */
function reuseFrom(
	cursor: number,
	length: number,
	durationSec: number,
): number {
	return cursor + length <= durationSec + TIME_EPSILON_SEC ? cursor : 0;
}

/** Seconds of continuous footage the last shots of this clip already run. */
function runLength(shots: Shot[], clipId: string): number {
	let total = 0;
	for (let i = shots.length - 1; i >= 0; i--) {
		const shot = shots[i];
		if (shot.clipId !== clipId) break;
		total += shot.vEndSec - shot.vStartSec;
		const before = shots[i - 1];
		if (
			!before ||
			before.clipId !== clipId ||
			Math.abs(before.sourceOutSec - shot.sourceInSec) > 0.01
		)
			break;
	}
	return total;
}

/**
 * Shots of the same clip where the footage carries straight on are one shot
 * on screen, so they become one shot in the plan.
 */
export function joinContinuousShots(shots: Shot[]): Shot[] {
	const out: Shot[] = [];
	for (const shot of shots) {
		const last = out[out.length - 1];
		if (
			last &&
			last.clipId === shot.clipId &&
			Math.abs(last.sourceOutSec - shot.sourceInSec) <= 0.01 &&
			Math.abs(last.vEndSec - shot.vStartSec) <= 0.01 &&
			shot.vEndSec - last.vStartSec <=
				LOCAL_PLANNER.maxRunSec + TIME_EPSILON_SEC
		) {
			last.vEndSec = shot.vEndSec;
			last.sourceOutSec = round3(
				last.sourceInSec + (last.vEndSec - last.vStartSec),
			);
			continue;
		}
		out.push({ ...shot });
	}
	return out;
}

function shorten(text: string): string {
	return text.length > 48 ? `${text.slice(0, 45).trimEnd()}…` : text;
}
