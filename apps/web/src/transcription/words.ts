import type { TranscriptionSegment, TranscriptionWord } from "./types";

/**
 * Whisper sometimes stretches a word's start back over the silence before
 * it (most often the first word, which can come back as starting at 0 s).
 * A spoken word rarely lasts longer than this, so anything longer is
 * treated as leading silence and its start is pulled forward.
 */
const MAX_PLAUSIBLE_WORD_SECONDS = 1.2;
const STRETCHED_WORD_ASSUMED_SECONDS = 0.6;

/** A pause this long between words starts a new segment. */
const SEGMENT_BREAK_GAP_SECONDS = 0.8;
const MAX_WORDS_PER_SEGMENT = 22;
const SENTENCE_END = /[.!?]["')\]]?$/;

export function tidyWordTimings({
	words,
}: {
	words: TranscriptionWord[];
}): TranscriptionWord[] {
	const tidied: TranscriptionWord[] = [];
	for (const word of words) {
		const text = word.text.trim();
		if (!text) continue;

		let { start, end } = word;
		if (!Number.isFinite(start)) start = tidied.at(-1)?.end ?? 0;
		if (!Number.isFinite(end) || end < start) end = start;

		if (end - start > MAX_PLAUSIBLE_WORD_SECONDS) {
			start = end - STRETCHED_WORD_ASSUMED_SECONDS;
		}

		const previousEnd = tidied.at(-1)?.end ?? 0;
		if (start < previousEnd) start = previousEnd;
		if (end < start) end = start;

		tidied.push({ text, start, end });
	}
	return tidied;
}

/**
 * Groups words into phrase-sized segments: a segment ends at the end of a
 * sentence, at a noticeable pause, or once it gets long.
 */
export function groupWordsIntoSegments({
	words,
}: {
	words: TranscriptionWord[];
}): TranscriptionSegment[] {
	const segments: TranscriptionSegment[] = [];
	let current: TranscriptionWord[] = [];

	const flush = () => {
		if (current.length === 0) return;
		segments.push({
			text: current.map((word) => word.text).join(" "),
			start: current[0].start,
			end: current[current.length - 1].end,
		});
		current = [];
	};

	words.forEach((word, index) => {
		current.push(word);
		const next = words[index + 1];
		const endsSentence = SENTENCE_END.test(word.text);
		const pauseFollows =
			next !== undefined && next.start - word.end >= SEGMENT_BREAK_GAP_SECONDS;
		if (
			endsSentence ||
			pauseFollows ||
			current.length >= MAX_WORDS_PER_SEGMENT
		) {
			flush();
		}
	});
	flush();

	return segments;
}
