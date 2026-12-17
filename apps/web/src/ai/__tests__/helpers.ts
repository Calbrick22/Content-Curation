import type {
	ClipDescription,
	ClipSegment,
	EditPlanOutput,
	Shot,
	TimedTranscript,
	TimedWord,
} from "../schemas";
import type { PlanContext } from "../validate";

/**
 * Words with made-up but realistic timings: 0.3 s per word, 0.1 s between
 * words and 0.5 s after a sentence, starting at `startSec`.
 */
export function timedWords(text: string, startSec = 0): TimedWord[] {
	const words: TimedWord[] = [];
	let t = startSec;
	for (const token of text.split(/\s+/).filter(Boolean)) {
		words.push({ text: token, start: t, end: t + 0.3 });
		t += 0.3 + (/[.!?]$/.test(token) ? 0.5 : 0.1);
	}
	return words;
}

export function transcript(
	text: string,
	{ startSec = 0, tailSec = 0.2 }: { startSec?: number; tailSec?: number } = {},
): TimedTranscript {
	const words = timedWords(text, startSec);
	const last = words[words.length - 1];
	return {
		durationSec: (last ? last.end : startSec) + tailSec,
		words,
	};
}

export function segment(
	startSec: number,
	endSec: number,
	overrides: Partial<ClipSegment> & { face?: boolean } = {},
): ClipSegment {
	const { face, ...rest } = overrides;
	return {
		startSec,
		endSec,
		description: "something",
		usability: "good",
		flags: {
			faceVisible: face ?? false,
			shaky: false,
			dark: false,
			blurry: false,
			static: false,
		},
		...rest,
	};
}

export function clip(
	clipId: string,
	durationSec: number,
	segments: ClipSegment[] = [segment(0, durationSec)],
): ClipDescription {
	return {
		clipId,
		durationSec,
		promptVersion: "test",
		summary: `${clipId} summary`,
		setting: "somewhere",
		activity: "something",
		visibleText: [],
		tags: [clipId],
		mood: null,
		segments,
		confidence: "high",
	};
}

export function shot(
	vStartSec: number,
	vEndSec: number,
	clipId: string,
	sourceInSec = 0,
): Shot {
	return {
		vStartSec,
		vEndSec,
		clipId,
		sourceInSec,
		sourceOutSec:
			Math.round((sourceInSec + (vEndSec - vStartSec)) * 1000) / 1000,
		matchType: "literal",
		reason: "test",
	};
}

export function plan(
	shots: Shot[],
	extra: Partial<EditPlanOutput> = {},
): EditPlanOutput {
	return { title: "A good day", shots, overlays: [], ...extra };
}

/**
 * 13 words in 3 sentences, 6.1 s long. Sentences end at 1.5 and 3.9 s and
 * the next ones start at 2.0 and 4.4 s, so 1.75 and 4.15 are clean cuts.
 * Words are 0.3 s long with 0.1 s between them.
 */
export function standardContext(): PlanContext {
	return {
		transcript: transcript(
			"Shipped the dashboard today. Then coffee by the canal. Climbing tonight was great.",
		),
		catalog: [clip("laptop", 8), clip("coffee", 5), clip("climb", 10)],
	};
}
