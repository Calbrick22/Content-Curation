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
	createdAt: string;
	updatedAt: string;
}
