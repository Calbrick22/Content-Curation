/**
 * Whole-video scores for a cut (docs/auto-edit-v2.md): what the footage on
 * screen looks like and how the shots follow each other, rather than whether
 * each sentence got the "right" clip. They need no labels, so they work on
 * real days as well as the made-up ones.
 */
import type { Moment } from "@/ai/footage/analysis";

export interface CutShot {
	startSec: number;
	endSec: number;
	clipId: string;
	sourceInSec: number;
	sourceOutSec: number;
}

export interface ClipFootage {
	id: string;
	type: "video" | "image";
	/** From the footage analysis; empty when it couldn't be read. */
	moments: Moment[];
}

export const VIDEO_METRICS = {
	/** Shots shorter than this flash past. */
	shortSec: 1.2,
	/** Shots longer than this drag, unless something happens in them. */
	longSec: 6,
	/** Footage shown again within this many seconds of video is a replay. */
	replayWindowSec: 10,
	/** A clip cutting to itself less than this far ahead looks like a glitch. */
	jumpCutMaxSec: 1,
	/** Moments below this quality are poor footage. */
	lowQuality: 0.5,
	/** A scene change this far inside a shot counts as an extra cut. */
	sceneCutMarginSec: 0.3,
};

export interface VideoScores {
	shots: number;
	durationSec: number;
	shotSec: { mean: number; min: number; median: number; max: number };
	/** Spread of shot lengths: standard deviation over mean. */
	shotSpread: number;
	shortShots: number;
	longShots: number;
	/** Mean quality of the footage on screen, weighted by time; null if unknown. */
	quality: number | null;
	/** Seconds on screen of poor or shaky footage. */
	lowQualitySec: number;
	shakySec: number;
	/** Shots that show footage seen in the last few seconds. */
	replays: number;
	/** A clip cutting to itself a moment further on. */
	jumpCuts: number;
	/** Replays plus jump cuts: should be 0. */
	stutters: number;
	/** Scene changes inside shots, which read as cuts nobody chose. */
	sceneCutsInShots: number;
	clipsUsed: number;
	clipsTotal: number;
	/** Mean brightness change across cuts, 0 to 1; null if unknown. */
	brightnessJump: number | null;
}

function overlap(a0: number, a1: number, b0: number, b1: number): number {
	return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
}

function momentAt(moments: Moment[], timeSec: number): Moment | null {
	if (moments.length === 0) return null;
	return (
		moments.find((m) => timeSec >= m.startSec && timeSec < m.endSec) ??
		(timeSec < moments[0].startSec ? moments[0] : moments[moments.length - 1])
	);
}

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function scoreVideo({
	shots: unsorted,
	clips,
}: {
	shots: CutShot[];
	clips: ClipFootage[];
}): VideoScores {
	const shots = [...unsorted].sort((a, b) => a.startSec - b.startSec);
	const byId = new Map(clips.map((clip) => [clip.id, clip]));
	const lengths = shots.map((s) => s.endSec - s.startSec);
	const mean = lengths.length
		? lengths.reduce((a, b) => a + b, 0) / lengths.length
		: 0;
	const sd = lengths.length
		? Math.sqrt(
				lengths.reduce((a, b) => a + (b - mean) ** 2, 0) / lengths.length,
			)
		: 0;

	let knownSec = 0;
	let qualitySum = 0;
	let lowQualitySec = 0;
	let shakySec = 0;
	let sceneCutsInShots = 0;
	for (const shot of shots) {
		const moments = byId.get(shot.clipId)?.moments ?? [];
		const isImage = byId.get(shot.clipId)?.type === "image";
		for (const m of moments) {
			// A photo looks the same however long it's held.
			const t = isImage
				? shot.endSec - shot.startSec
				: overlap(shot.sourceInSec, shot.sourceOutSec, m.startSec, m.endSec);
			if (t <= 0) continue;
			knownSec += t;
			qualitySum += t * m.quality;
			if (m.quality < VIDEO_METRICS.lowQuality) lowQualitySec += t;
			if (m.motion === "shaky") shakySec += t;
			if (isImage) break;
		}
		if (!isImage) {
			for (const m of moments.slice(1)) {
				if (
					m.startSec > shot.sourceInSec + VIDEO_METRICS.sceneCutMarginSec &&
					m.startSec < shot.sourceOutSec - VIDEO_METRICS.sceneCutMarginSec
				) {
					sceneCutsInShots++;
				}
			}
		}
	}

	let replays = 0;
	let jumpCuts = 0;
	const jumps: number[] = [];
	for (const [i, shot] of shots.entries()) {
		const isImage = byId.get(shot.clipId)?.type === "image";
		const replayed = shots
			.slice(0, i)
			.some(
				(earlier) =>
					earlier.clipId === shot.clipId &&
					earlier.endSec > shot.startSec - VIDEO_METRICS.replayWindowSec &&
					(isImage ||
						overlap(
							earlier.sourceInSec,
							earlier.sourceOutSec,
							shot.sourceInSec,
							shot.sourceOutSec,
						) > 0.1),
			);
		if (replayed) replays++;
		if (i === 0) continue;
		const previous = shots[i - 1];
		if (previous.clipId === shot.clipId && !isImage && !replayed) {
			const gap = shot.sourceInSec - previous.sourceOutSec;
			if (gap > 0.05 && gap < VIDEO_METRICS.jumpCutMaxSec) jumpCuts++;
		}
		const out = momentAt(
			byId.get(previous.clipId)?.moments ?? [],
			Math.max(0, previous.sourceOutSec - 0.01),
		);
		const into = momentAt(
			byId.get(shot.clipId)?.moments ?? [],
			shot.sourceInSec + 0.01,
		);
		if (out && into) jumps.push(Math.abs(out.brightness - into.brightness));
	}

	return {
		shots: shots.length,
		durationSec: shots.length ? shots[shots.length - 1].endSec : 0,
		shotSec: {
			mean,
			min: lengths.length ? Math.min(...lengths) : 0,
			median: lengths.length ? median(lengths) : 0,
			max: lengths.length ? Math.max(...lengths) : 0,
		},
		shotSpread: mean > 0 ? sd / mean : 0,
		shortShots: lengths.filter((l) => l < VIDEO_METRICS.shortSec).length,
		longShots: lengths.filter((l) => l > VIDEO_METRICS.longSec).length,
		quality: knownSec > 0 ? qualitySum / knownSec : null,
		lowQualitySec,
		shakySec,
		replays,
		jumpCuts,
		stutters: replays + jumpCuts,
		sceneCutsInShots,
		clipsUsed: new Set(shots.map((s) => s.clipId)).size,
		clipsTotal: clips.length,
		brightnessJump: jumps.length
			? jumps.reduce((a, b) => a + b, 0) / jumps.length
			: null,
	};
}

/**
 * How much of a draft survived editing: the share of the video's time where
 * the same clip is on screen in both, and how many cuts moved or went.
 */
export function draftAgreement(
	draft: CutShot[],
	final: CutShot[],
): { sameClipShare: number; shotsDraft: number; shotsFinal: number } {
	const end = Math.max(
		0,
		...draft.map((s) => s.endSec),
		...final.map((s) => s.endSec),
	);
	let same = 0;
	for (const a of draft) {
		for (const b of final) {
			if (a.clipId === b.clipId)
				same += overlap(a.startSec, a.endSec, b.startSec, b.endSec);
		}
	}
	return {
		sameClipShare: end > 0 ? same / end : 1,
		shotsDraft: draft.length,
		shotsFinal: final.length,
	};
}

/** A plan's shots as a cut. */
export function cutFromPlan(plan: {
	shots: Array<{
		vStartSec: number;
		vEndSec: number;
		clipId: string;
		sourceInSec: number;
		sourceOutSec: number;
	}>;
}): CutShot[] {
	return plan.shots.map((shot) => ({
		startSec: shot.vStartSec,
		endSec: shot.vEndSec,
		clipId: shot.clipId,
		sourceInSec: shot.sourceInSec,
		sourceOutSec: shot.sourceOutSec,
	}));
}
