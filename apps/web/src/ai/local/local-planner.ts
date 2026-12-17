import { LOCAL_PLANNER, RENDER_CONSTRAINTS, TIME_EPSILON_SEC } from "../config";
import {
	gapCutPoints,
	groupSentences,
	round3,
	type Sentence,
	sortedWords,
} from "../cuts";
import { usableWindows } from "../fallback";
import type { EditPlanOutput, MatchType, Shot } from "../schemas";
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

/**
 * Cut points inside one stretch, on gaps between words, each shot between
 * `shotMin` and `shotMax` long where the words allow.
 */
function cutSpan(
	start: number,
	end: number,
	gaps: number[],
	shotMax: number,
): number[] {
	const [low, high] = LOCAL_PLANNER.shotRangeSec;
	const max = Math.max(Math.min(high, shotMax), 0.1);
	const min = Math.min(low, max);
	const length = end - start;
	if (length <= max + TIME_EPSILON_SEC) return [start, end];

	// Even shots near the target length, then each cut moved to a nearby gap.
	const count = Math.max(
		Math.ceil(length / max),
		Math.round(length / LOCAL_PLANNER.targetShotSec),
	);
	const cuts = [start];
	const minShot = RENDER_CONSTRAINTS.minShotSec;
	for (let k = 1; k < count; k++) {
		const ideal = start + (length * k) / count;
		const previous = cuts[cuts.length - 1];
		const earliest = previous + Math.min(min, (end - previous) / 2);
		const latest = Math.min(previous + max, end - minShot);
		if (latest <= earliest) break;
		const nearby = gaps.filter(
			(point) =>
				point >= earliest &&
				point <= latest &&
				Math.abs(point - ideal) <= LOCAL_PLANNER.snapToGapSec,
		);
		const cut = nearby.length
			? nearby.reduce((best, point) =>
					Math.abs(point - ideal) < Math.abs(best - ideal) ? point : best,
				)
			: Math.min(Math.max(ideal, earliest), latest);
		cuts.push(cut);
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
	const gaps = gapCutPoints(sortedWords(context.transcript.words), duration);
	const longestClip = Math.max(...usable.map((clip) => clip.durationSec));
	const spans = sentenceSpans(sentences, fits, usable, duration);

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
	const shots: Shot[] = [];
	const notes: SentenceNote[] = [];

	for (const span of spans) {
		const cuts = cutSpan(span.start, span.end, gaps, longestClip);
		const ranked = [...span.shares.entries()].sort((a, b) => b[1] - a[1]);
		const topClip = ranked[0]?.[0] ?? null;
		const text = span.sentences.map((s) => s.text).join(" ");
		let spanClip: string | null = null;

		for (let i = 0; i < cuts.length - 1; i++) {
			const length = cuts[i + 1] - cuts[i];
			const previous = shots[shots.length - 1]?.clipId;
			let choice: {
				clip: ClipEmbeddings;
				value: number;
				sourceIn: number;
				isFresh: boolean;
			} | null = null;

			for (const clip of usable) {
				if (clip.durationSec < length - TIME_EPSILON_SEC) continue;
				const share = span.shares.get(clip.clipId) ?? 0;
				const frameFit = span.frameFit.get(clip.clipId) ?? [];
				const freshIn = placeIn(
					fresh.get(clip.clipId) ?? [],
					length,
					clip,
					frameFit,
				);
				const isFresh = freshIn !== null;
				const sourceIn =
					freshIn ??
					placeIn(
						[{ startSec: 0, endSec: clip.durationSec }],
						length,
						clip,
						frameFit,
					) ??
					0;
				const value =
					share -
					(isFresh ? 0 : LOCAL_PLANNER.reusePenalty) -
					(clip.clipId === previous ? LOCAL_PLANNER.repeatPenalty : 0);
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
			spanClip ??= clip.clipId;
			const share = span.shares.get(clip.clipId) ?? 0;
			const matchType: MatchType = span.unsure
				? "filler"
				: clip.clipId === topClip
					? "literal"
					: "thematic";
			shots.push({
				vStartSec: round3(cuts[i]),
				vEndSec: round3(cuts[i + 1]),
				clipId: clip.clipId,
				sourceInSec: round3(sourceIn),
				sourceOutSec: round3(sourceOut),
				matchType,
				reason: span.unsure
					? `No clip clearly fits "${shorten(text)}"; picked by the sentences around it.`
					: `On-device match ${Math.round(share * 100)}% for "${shorten(text)}".`,
			});
		}

		notes.push({
			text,
			startSec: round3(span.start),
			endSec: round3(span.end),
			clipId: spanClip,
			share: round3(span.shares.get(spanClip ?? "") ?? 0),
			unsure: span.unsure,
		});
	}

	for (let i = 1; i < shots.length; i++) {
		shots[i].vStartSec = shots[i - 1].vEndSec;
	}
	return { plan: { title: "", shots, overlays: [] }, notes };
}

function shorten(text: string): string {
	return text.length > 48 ? `${text.slice(0, 45).trimEnd()}…` : text;
}
