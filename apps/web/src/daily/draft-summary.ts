/**
 * Plain-language summary of a draft for the Today screen: how much of the
 * voiceover has clips that match it, where the video just flows, and
 * whether there's enough footage to avoid repeats.
 */
import type { Shot } from "@/ai/schemas";

export interface SentenceNoteLike {
	text: string;
	unsure: boolean;
}

/** A row of the storyboard: one matched shot, or a run of flowing shots. */
export type StoryboardRow =
	| {
			kind: "match";
			startSec: number;
			endSec: number;
			clipId: string;
	  }
	| {
			kind: "flow";
			startSec: number;
			endSec: number;
			clipIds: string[];
	  };

/** Shots grouped for reading: flowing shots side by side become one row. */
export function storyboard(shots: Shot[]): StoryboardRow[] {
	const rows: StoryboardRow[] = [];
	for (const shot of shots) {
		const last = rows[rows.length - 1];
		if (shot.matchType === "filler") {
			if (last?.kind === "flow") {
				last.endSec = shot.vEndSec;
				last.clipIds.push(shot.clipId);
			} else {
				rows.push({
					kind: "flow",
					startSec: shot.vStartSec,
					endSec: shot.vEndSec,
					clipIds: [shot.clipId],
				});
			}
			continue;
		}
		rows.push({
			kind: "match",
			startSec: shot.vStartSec,
			endSec: shot.vEndSec,
			clipId: shot.clipId,
		});
	}
	return rows;
}

/** One line on how the clips relate to the words. */
export function matchSummary(notes: SentenceNoteLike[]): string | null {
	if (notes.length === 0) return null;
	const matched = notes.filter((note) => !note.unsure).length;
	if (matched === notes.length) {
		return "Every sentence has a clip that fits it.";
	}
	if (matched === 0) {
		return "No clip clearly shows what you talk about, so the video flows through your clips in the order you filmed them, with longer shots and soft fades.";
	}
	return `${matched} of ${notes.length} sentences have a clip that fits. The rest flow through your other clips, with longer shots and soft fades.`;
}

/** Seconds a still photo can comfortably hold the screen. */
const PHOTO_SEC = 3;

/**
 * A tip when there's too little footage for the voiceover, so some of it
 * has to play twice. Null when there's enough.
 */
export function footageTip({
	clips,
	voiceoverSec,
}: {
	clips: { type: string; durationSec?: number }[];
	voiceoverSec: number;
}): string | null {
	const footage = clips.reduce(
		(sum, clip) =>
			sum + (clip.type === "image" ? PHOTO_SEC : (clip.durationSec ?? 0)),
		0,
	);
	if (voiceoverSec <= 0 || footage >= voiceoverSec * 1.2) return null;
	const have = Math.round(footage);
	const need = Math.round(voiceoverSec);
	return footage < voiceoverSec
		? `You have about ${have} s of footage for a ${need} s voiceover, so some of it plays twice. A few more clips would make it livelier.`
		: `You have about ${have} s of footage for a ${need} s voiceover, so there's little to choose from. A few more clips would make it livelier.`;
}
