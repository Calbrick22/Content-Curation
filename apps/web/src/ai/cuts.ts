import type { ClipDescription, ClipSegment, TimedWord } from "./schemas";

/*
 * Where a cut may fall in the voiceover. A cut inside a word looks and sounds
 * wrong, so cuts go in the gaps between words: at the middle of the gap, or
 * on the shared edge when two words touch.
 */

/** How far inside a word a cut can be before it counts as mid-word. */
const WORD_EDGE_TOLERANCE_SEC = 0.04;

export function sortedWords(words: TimedWord[]): TimedWord[] {
	return words
		.filter(
			(word) =>
				Number.isFinite(word.start) &&
				Number.isFinite(word.end) &&
				word.end > word.start,
		)
		.sort((a, b) => a.start - b.start);
}

/** The word a time falls inside, if any (ignoring its very edges). */
export function wordAt(
	words: TimedWord[],
	timeSec: number,
): { word: TimedWord; index: number } | null {
	for (let index = 0; index < words.length; index++) {
		const word = words[index];
		if (word.start > timeSec) return null;
		if (
			timeSec > word.start + WORD_EDGE_TOLERANCE_SEC &&
			timeSec < word.end - WORD_EDGE_TOLERANCE_SEC
		) {
			return { word, index };
		}
	}
	return null;
}

export function isMidWord(words: TimedWord[], timeSec: number): boolean {
	return wordAt(words, timeSec) !== null;
}

/** The best place to cut in the gap before word `index` (0 = start). */
function cutBefore(words: TimedWord[], index: number): number {
	const next = words[index];
	const previous = words[index - 1];
	if (!previous) return next.start;
	return (previous.end + next.start) / 2;
}

/** The best place to cut in the gap after word `index`. */
function cutAfter(words: TimedWord[], index: number): number {
	const previous = words[index];
	const next = words[index + 1];
	if (!next) return previous.end;
	return (previous.end + next.start) / 2;
}

/**
 * The gaps on either side of the word a time falls inside, nearest first.
 * Empty when the time is already between words.
 */
export function gapsAround(words: TimedWord[], timeSec: number): number[] {
	const hit = wordAt(words, timeSec);
	if (!hit) return [];
	const before = cutBefore(words, hit.index);
	const after = cutAfter(words, hit.index);
	return timeSec - before <= after - timeSec
		? [before, after]
		: [after, before];
}

/**
 * Moves a time that falls inside a word to the nearest gap. Times already in
 * a gap are returned unchanged.
 */
export function snapToWordGap(words: TimedWord[], timeSec: number): number {
	const hit = wordAt(words, timeSec);
	if (!hit) return timeSec;
	const before = cutBefore(words, hit.index);
	const after = cutAfter(words, hit.index);
	return timeSec - before <= after - timeSec ? before : after;
}

/**
 * Every good cut point: the middle of each gap between words, plus 0 and the
 * end. Long silences also allow cuts anywhere inside them, which callers get
 * by checking isMidWord instead.
 */
export function gapCutPoints(
	words: TimedWord[],
	durationSec: number,
): number[] {
	const points = new Set<number>([0, durationSec]);
	for (let index = 0; index < words.length - 1; index++) {
		points.add(cutAfter(words, index));
	}
	if (words.length > 0) {
		points.add(words[words.length - 1].end);
	}
	return [...points]
		.filter((point) => point >= 0 && point <= durationSec)
		.sort((a, b) => a - b);
}

/** Words that end a sentence, for grouping the transcript. */
const SENTENCE_END = /[.!?…]["')\]]*$/;

export interface Sentence {
	index: number;
	text: string;
	start: number;
	end: number;
	words: TimedWord[];
}

/**
 * Splits words into sentences at end punctuation, or at a pause of 1 s or more
 * when the transcriber left out punctuation.
 */
export function groupSentences(words: TimedWord[]): Sentence[] {
	const sentences: Sentence[] = [];
	let current: TimedWord[] = [];
	const flush = () => {
		if (current.length === 0) return;
		sentences.push({
			index: sentences.length,
			text: current
				.map((word) => word.text.trim())
				.join(" ")
				.trim(),
			start: current[0].start,
			end: current[current.length - 1].end,
			words: current,
		});
		current = [];
	};
	const sorted = sortedWords(words);
	sorted.forEach((word, index) => {
		current.push(word);
		const next = sorted[index + 1];
		const pause = next ? next.start - word.end : 0;
		if (SENTENCE_END.test(word.text.trim()) || pause >= 1) flush();
	});
	flush();
	return sentences;
}

/** Segments a shot can safely use: no visible face, not marked poor. */
export function isUsableSegment(segment: ClipSegment): boolean {
	return !segment.flags.faceVisible && segment.usability !== "poor";
}

/** The segment that contains a source time, if any. */
export function segmentAt(
	clip: ClipDescription,
	sourceSec: number,
): ClipSegment | null {
	return (
		clip.segments.find(
			(segment) =>
				sourceSec >= segment.startSec - 0.01 &&
				sourceSec <= segment.endSec + 0.01,
		) ?? null
	);
}

/**
 * Seconds of a source window [inSec, outSec] that fall in segments flagged
 * with a visible face.
 */
export function faceSecondsIn(
	clip: ClipDescription,
	inSec: number,
	outSec: number,
): number {
	let total = 0;
	for (const segment of clip.segments) {
		if (!segment.flags.faceVisible) continue;
		const overlap =
			Math.min(outSec, segment.endSec) - Math.max(inSec, segment.startSec);
		if (overlap > 0) total += overlap;
	}
	return total;
}

export function round3(value: number): number {
	return Math.round(value * 1000) / 1000;
}
