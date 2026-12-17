import type {
	TranscriptionLanguage,
	TranscriptionModelId,
} from "@/transcription/types";

/** Canvas for every day's project: vertical 9:16 for TikTok. */
export const DAY_CANVAS_SIZE = { width: 1080, height: 1920 };

/**
 * Whisper model for the voiceover. "base" gave accurate word timings at
 * about 2.5x the speed of "small" in testing; see DECISIONS.md.
 */
export const DAY_TRANSCRIPTION_MODEL: TranscriptionModelId = "whisper-base";

/**
 * Fixed rather than auto-detected: a wrong guess produces nonsense, and the
 * voiceovers are in English. Change this if that stops being true.
 */
export const DAY_TRANSCRIPTION_LANGUAGE: TranscriptionLanguage = "en";

/** Recording stops by itself after this long. */
export const MAX_VOICEOVER_SECONDS = 180;
