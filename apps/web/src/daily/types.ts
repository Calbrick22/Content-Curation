import type { SentenceNote } from "@/ai/local/local-planner";
import type { AiUsage, ClipDescription, EditPlan } from "@/ai/schemas";
import type {
	TranscriptionSegment,
	TranscriptionWord,
} from "@/transcription/types";

export interface DayVoiceover {
	assetId: string;
	mimeType: string;
	durationSec: number;
	recordedAt: string;
}

export interface DayTranscript {
	text: string;
	language: string;
	modelId: string;
	words: TranscriptionWord[];
	segments: TranscriptionSegment[];
	/** How long this device took, to judge model choice on a real phone. */
	timings: {
		/** Download (first time only) and load of the speech model. */
		modelReadyMs: number;
		transcribeMs: number;
	};
	createdAt: string;
}

/** The draft edit for a day, before it is applied to the timeline. */
export interface DayDraft {
	plan: EditPlan;
	/** What the planner was told about each clip. */
	catalog: ClipDescription[];
	/** The clips and voiceover the draft was built from, to spot changes. */
	inputsKey: string;
	notices: string[];
	/** On-device drafts: how each sentence was matched, for the draft card. */
	notes?: SentenceNote[];
	createdAt: string;
	/** When the draft was laid out on the timeline. */
	appliedAt?: string;
	/** The timeline as laid out, to tell whether it has been tweaked since. */
	appliedFingerprint?: string;
}

/**
 * One day's entry. The clips and the voiceover live in an ordinary editor
 * project (`projectId`); this record adds what the editor doesn't track.
 * Clips are the project's video and image assets, so removing one in the
 * editor also removes it here.
 */
export interface DayRecord {
	projectId: string;
	/** Local calendar date, YYYY-MM-DD. */
	date: string;
	/** How many days have been recorded, including this one. */
	dayNumber: number;
	voiceover: DayVoiceover | null;
	transcript: DayTranscript | null;
	/** Missing on records from before the AI draft existed. */
	draft?: DayDraft | null;
	/** When the finished video was last made (it is kept in daily-cut-exports). */
	exportedAt?: string;
	/** Every AI call made for this day, for the cost panel. */
	aiUsage?: AiUsage[];
	createdAt: string;
	updatedAt: string;
}
