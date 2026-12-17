import { RENDER_CONSTRAINTS, TIME_EPSILON_SEC } from "./config";
import { gapsAround, round3, sortedWords } from "./cuts";
import type { EditPlanOutput, Overlay, Shot } from "./schemas";
import { errorsOnly, type PlanContext, validateEditPlan } from "./validate";

/** A gap or overlap between shots larger than this isn't a small fix. */
export const MAJOR_GAP_SEC = 1;
/** Silence at the start or end can be covered by stretching up to this. */
export const MAJOR_EDGE_GAP_SEC = 3;
/** Moving footage by less than this isn't worth reporting. */
const REPORTABLE_SOURCE_SHIFT_SEC = 0.25;

export interface RepairResult {
	plan: EditPlanOutput;
	/** Small fixes made, in plain words. */
	repairs: string[];
	/**
	 * Problems too big to fix quietly. Non-empty means: retry the model with
	 * these, or fall back.
	 */
	major: string[];
}

const fmt = (seconds: number) => `${seconds.toFixed(2)} s`;

interface WorkingShot {
	/** Index in the model's plan, for messages. */
	from: number;
	shot: Shot;
}

/**
 * Fixes small problems in a plan in code: closes small gaps and overlaps by
 * moving the cut, stretches the first and last shots over silence, moves
 * mid-word cuts to the nearest gap between words, merges shots that are too
 * short into a neighbour, keeps footage inside the clip and trims overlays
 * and the title. Anything bigger is reported in `major`.
 */
export function repairEditPlan(
	raw: EditPlanOutput,
	context: PlanContext,
): RepairResult {
	const repairs: string[] = [];
	const major: string[] = [];
	const duration = context.transcript.durationSec;
	const clips = new Map(context.catalog.map((clip) => [clip.clipId, clip]));
	const words = sortedWords(context.transcript.words);
	const eps = TIME_EPSILON_SEC;

	// 1. Drop shots that can't be used at all.
	const working: WorkingShot[] = [];
	raw.shots.forEach((shot, index) => {
		const label = `shot ${index + 1}`;
		if (
			![
				shot.vStartSec,
				shot.vEndSec,
				shot.sourceInSec,
				shot.sourceOutSec,
			].every(Number.isFinite)
		) {
			major.push(`Removed ${label}: it has a missing time.`);
			return;
		}
		if (!clips.has(shot.clipId)) {
			major.push(
				`Removed ${label}: clip "${shot.clipId}" isn't in the catalog.`,
			);
			return;
		}
		if (shot.vStartSec >= duration - eps) {
			repairs.push(`Removed ${label}: it starts after the voiceover ends.`);
			return;
		}
		if (shot.vEndSec - shot.vStartSec <= eps) {
			repairs.push(`Removed ${label}: it has no length.`);
			return;
		}
		working.push({ from: index, shot: { ...shot } });
	});

	if (working.length === 0) {
		major.push("The plan has no usable shots.");
		return { plan: { ...raw, shots: [] }, repairs, major };
	}

	working.sort((a, b) => a.shot.vStartSec - b.shot.vStartSec);
	// Where each shot's footage lines up with the voiceover, so that moving a
	// cut also moves the footage and keeps it in step.
	const anchor = new Map(
		working.map(({ shot }) => [shot, shot.sourceInSec - shot.vStartSec]),
	);

	// 2. Turn the shots into a list of cuts, closing gaps and overlaps.
	const firstStart = working[0].shot.vStartSec;
	if (firstStart > eps) {
		const note = `Stretched the first shot back to 0 s over ${fmt(firstStart)} of nothing.`;
		(firstStart > MAJOR_EDGE_GAP_SEC ? major : repairs).push(note);
	}
	for (let i = 1; i < working.length; i++) {
		const previous = working[i - 1];
		const current = working[i];
		const delta = current.shot.vStartSec - previous.shot.vEndSec;
		if (Math.abs(delta) <= eps) continue;
		const note =
			delta > 0
				? `Closed a ${fmt(delta)} gap after shot ${previous.from + 1} at ${fmt(previous.shot.vEndSec)} by extending it.`
				: `Trimmed a ${fmt(-delta)} overlap between shots ${previous.from + 1} and ${current.from + 1} at ${fmt(current.shot.vStartSec)}.`;
		(Math.abs(delta) > MAJOR_GAP_SEC ? major : repairs).push(note);
	}
	const lastEnd = Math.min(working[working.length - 1].shot.vEndSec, duration);
	if (working[working.length - 1].shot.vEndSec > duration + eps) {
		repairs.push(
			`Cut the last shot at the end of the voiceover (${fmt(duration)}).`,
		);
	} else if (lastEnd < duration - eps) {
		const gap = duration - lastEnd;
		const note = `Stretched the last shot to the end over ${fmt(gap)} of nothing.`;
		(gap > MAJOR_EDGE_GAP_SEC ? major : repairs).push(note);
	}

	// cuts[i] is where shot i starts; the final entry is the end.
	const cuts = [
		0,
		...working.slice(1).map(({ shot }) => shot.vStartSec),
		duration,
	];

	// 3. Move cuts that fall inside a word to the nearest gap that keeps both
	// shots inside their clips. A mid-word cut is better than running past
	// the end of a clip, so with no such gap the cut stays.
	const fitsClip = (index: number, start: number, end: number) =>
		end - start <=
		(clips.get(working[index].shot.clipId)?.durationSec ?? 0) + eps;
	let snapped = 0;
	let leftMidWord = 0;
	for (let i = 1; i < cuts.length - 1; i++) {
		const options = gapsAround(words, cuts[i]);
		if (options.length === 0) continue;
		const target = options.find(
			(t) =>
				t > cuts[i - 1] + eps &&
				t < cuts[i + 1] - eps &&
				fitsClip(i - 1, cuts[i - 1], t) &&
				fitsClip(i, t, cuts[i + 1]),
		);
		if (target === undefined) {
			leftMidWord++;
			continue;
		}
		cuts[i] = target;
		snapped++;
	}
	if (snapped > 0) {
		repairs.push(
			`Moved ${snapped} cut${snapped === 1 ? "" : "s"} out of the middle of a word.`,
		);
	}
	if (leftMidWord > 0) {
		repairs.push(
			`Left ${leftMidWord} cut${leftMidWord === 1 ? "" : "s"} mid-word: moving ${leftMidWord === 1 ? "it" : "them"} would run past the end of a clip.`,
		);
	}

	// Snapping can put two cuts on the same gap, or out of order.
	const dedupe = () => {
		for (let i = 1; i < cuts.length; i++) {
			if (cuts[i] - cuts[i - 1] <= eps) {
				// Shot i-1 has no length left: drop it, keeping shot i's start.
				const dropAt = i - 1 === 0 ? i : i - 1;
				repairs.push(
					`Removed shot ${working[i - 1].from + 1}: it had no length after moving cuts.`,
				);
				cuts.splice(dropAt, 1);
				working.splice(i - 1, 1);
				i--;
			}
		}
	};
	dedupe();

	// 4. Fix shots shorter than the minimum: merge into a neighbour whose clip
	// has room, else lengthen the shot by moving the cut into its longer
	// neighbour, else merge anyway (then reported as major in step 5).
	const minShot = RENDER_CONSTRAINTS.minShotSec;
	const clipLength = (i: number) =>
		clips.get(working[i].shot.clipId)?.durationSec ?? 0;
	const length = (i: number) => cuts[i + 1] - cuts[i];
	const shotCountBeforeFix = working.length;
	let merged = 0;
	let lengthened = 0;
	for (let guard = 0; guard < 1000 && working.length > 1; guard++) {
		let shortest = -1;
		for (let i = 0; i < working.length; i++) {
			if (
				length(i) < minShot - eps &&
				(shortest === -1 || length(i) < length(shortest))
			) {
				shortest = i;
			}
		}
		if (shortest === -1) break;
		const i = shortest;
		const hasBefore = i > 0;
		const hasAfter = i < working.length - 1;
		const mergedLength = (n: number) =>
			cuts[Math.max(i, n) + 1] - cuts[Math.min(i, n)];
		const candidates = [
			...(hasBefore
				? [
						{
							neighbour: i - 1,
							fits: mergedLength(i - 1) <= clipLength(i - 1) + eps,
						},
					]
				: []),
			...(hasAfter
				? [
						{
							neighbour: i + 1,
							fits: mergedLength(i + 1) <= clipLength(i + 1) + eps,
						},
					]
				: []),
		].sort((x, y) => length(x.neighbour) - length(y.neighbour));
		const mergeInto = candidates.find((c) => c.fits);

		const donor = candidates
			.map((c) => c.neighbour)
			.sort((x, y) => length(y) - length(x))[0];
		const need = minShot - length(i);
		const canLengthen =
			donor !== undefined &&
			length(donor) - need >= minShot - eps &&
			minShot <= clipLength(i) + eps;

		if (mergeInto) {
			// Removing the cut between them lets the neighbour run over this shot.
			cuts.splice(mergeInto.neighbour < i ? i : i + 1, 1);
			working.splice(i, 1);
			merged++;
		} else if (canLengthen && donor !== undefined) {
			if (donor < i) cuts[i] -= need;
			else cuts[i + 1] += need;
			lengthened++;
		} else {
			const fallbackNeighbour = candidates[0].neighbour;
			cuts.splice(fallbackNeighbour < i ? i : i + 1, 1);
			working.splice(i, 1);
			merged++;
		}
	}
	if (lengthened > 0) {
		repairs.push(
			`Lengthened ${lengthened} shot${lengthened === 1 ? "" : "s"} to the ${fmt(minShot)} minimum by moving a cut.`,
		);
	}
	if (merged > 0) {
		const note = `Merged ${merged} shot${merged === 1 ? "" : "s"} shorter than ${fmt(minShot)} into a neighbour.`;
		(merged > Math.max(1, shotCountBeforeFix / 3) ? major : repairs).push(note);
	}

	// 5. Fit each shot's footage inside its clip, keeping it in step.
	const shots: Shot[] = working.map(({ shot, from }, i) => {
		const clip = clips.get(shot.clipId);
		const vStart = cuts[i];
		const vEnd = cuts[i + 1];
		const length = vEnd - vStart;
		const clipDuration = clip?.durationSec ?? 0;
		const wantedIn = (anchor.get(shot) ?? shot.sourceInSec) + vStart;
		let sourceIn = wantedIn;
		if (length > clipDuration + eps) {
			major.push(
				`Shot ${from + 1} needs ${fmt(length)} of footage but clip "${shot.clipId}" is only ${fmt(clipDuration)} long.`,
			);
			sourceIn = 0;
		} else {
			sourceIn = Math.min(Math.max(0, wantedIn), clipDuration - length);
			if (
				Math.abs(sourceIn - shot.sourceInSec) > REPORTABLE_SOURCE_SHIFT_SEC &&
				Math.abs(sourceIn - wantedIn) > eps
			) {
				repairs.push(
					`Moved shot ${from + 1}'s footage to ${fmt(sourceIn)} so it fits inside the clip.`,
				);
			}
		}
		return {
			...shot,
			vStartSec: round3(vStart),
			vEndSec: round3(vEnd),
			sourceInSec: round3(sourceIn),
			sourceOutSec: round3(sourceIn + (vEnd - vStart)),
		};
	});
	// Rounding can leave a hair between vEnd and the next vStart: share edges.
	for (let i = 1; i < shots.length; i++) {
		shots[i].vStartSec = shots[i - 1].vEndSec;
	}

	// 6. Overlays and title.
	const overlays = repairOverlays(raw.overlays, duration, repairs);
	const titleWords = raw.title.trim().split(/\s+/).filter(Boolean);
	let title = titleWords.join(" ");
	if (titleWords.length > RENDER_CONSTRAINTS.maxTitleWords) {
		title = titleWords.slice(0, RENDER_CONSTRAINTS.maxTitleWords).join(" ");
		repairs.push(
			`Shortened the title to ${RENDER_CONSTRAINTS.maxTitleWords} words.`,
		);
	}

	const plan: EditPlanOutput = { title, shots, overlays };

	// Safety net: anything the steps above missed is not a small fix.
	if (major.length === 0) {
		for (const remaining of errorsOnly(validateEditPlan(plan, context))) {
			major.push(remaining.message);
		}
	}

	return { plan, repairs, major };
}

function repairOverlays(
	overlays: Overlay[],
	duration: number,
	repairs: string[],
): Overlay[] {
	const kept: Overlay[] = [];
	overlays.forEach((overlay, index) => {
		const words = overlay.text.trim().split(/\s+/).filter(Boolean);
		if (words.length === 0) return;
		if (words.length > RENDER_CONSTRAINTS.maxOverlayWords) {
			repairs.push(
				`Removed overlay ${index + 1}: more than ${RENDER_CONSTRAINTS.maxOverlayWords} words.`,
			);
			return;
		}
		if (kept.length >= RENDER_CONSTRAINTS.maxOverlays) {
			repairs.push(
				`Removed overlay ${index + 1}: only ${RENDER_CONSTRAINTS.maxOverlays} are allowed.`,
			);
			return;
		}
		const at = Math.min(Math.max(0, overlay.atSec), duration);
		const end = Math.min(at + Math.max(0, overlay.durationSec), duration);
		if (end - at < 0.3) {
			repairs.push(
				`Removed overlay ${index + 1}: it doesn't fit inside the voiceover.`,
			);
			return;
		}
		if (
			at !== overlay.atSec ||
			Math.abs(end - at - overlay.durationSec) > 0.001
		) {
			repairs.push(`Moved overlay ${index + 1} inside the voiceover.`);
		}
		kept.push({
			text: words.join(" "),
			atSec: round3(at),
			durationSec: round3(end - at),
		});
	});
	return kept;
}

/**
 * The problems to send back to the model on its one retry: everything that
 * blocks the plan, plus the editing rules it broke.
 */
export function retryFeedback(
	raw: EditPlanOutput,
	context: PlanContext,
	major: string[],
): string[] {
	const fromValidator = validateEditPlan(raw, context)
		.filter(
			(item) =>
				item.severity === "error" ||
				item.code === "face-visible" ||
				item.code === "mid-word-cut",
		)
		.map((item) => item.message);
	const all = [...new Set([...fromValidator, ...major])];
	const limit = 25;
	return all.length > limit
		? [...all.slice(0, limit), `...and ${all.length - limit} more like these.`]
		: all;
}
