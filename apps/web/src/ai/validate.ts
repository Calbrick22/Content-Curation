import { RENDER_CONSTRAINTS, TIME_EPSILON_SEC } from "./config";
import { faceSecondsIn, isMidWord, segmentAt, sortedWords } from "./cuts";
import type {
	ClipDescription,
	EditPlanOutput,
	TimedTranscript,
	TimedWord,
} from "./schemas";

/** Everything a plan is checked against. */
export interface PlanContext {
	transcript: TimedTranscript;
	catalog: ClipDescription[];
}

/**
 * "error": the plan can't be applied as it is (coverage, timing or a missing
 * clip). "warning": it can be applied but breaks an editing rule.
 */
export type IssueSeverity = "error" | "warning";

export type IssueCode =
	| "no-shots"
	| "unknown-clip"
	| "bad-number"
	| "empty-shot"
	| "gap"
	| "overlap"
	| "start-gap"
	| "end-gap"
	| "past-end"
	| "source-out-of-range"
	| "length-mismatch"
	| "too-short"
	| "too-long"
	| "mid-word-cut"
	| "face-visible"
	| "poor-footage"
	| "too-many-overlays"
	| "overlay-too-long"
	| "overlay-out-of-range"
	| "title-too-long";

export interface PlanIssue {
	code: IssueCode;
	severity: IssueSeverity;
	message: string;
	shotIndex?: number;
}

const ERROR_CODES = new Set<IssueCode>([
	"no-shots",
	"unknown-clip",
	"bad-number",
	"empty-shot",
	"gap",
	"overlap",
	"start-gap",
	"end-gap",
	"past-end",
	"source-out-of-range",
	"length-mismatch",
	"too-short",
]);

function issue(
	code: IssueCode,
	message: string,
	shotIndex?: number,
): PlanIssue {
	return {
		code,
		severity: ERROR_CODES.has(code) ? "error" : "warning",
		message,
		shotIndex,
	};
}

const fmt = (seconds: number) => `${seconds.toFixed(2)} s`;

function wordCount(text: string): number {
	return text.trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Checks a plan against the voiceover and the clips. A plan with no "error"
 * issues covers the whole voiceover with consecutive shots that each fit
 * inside a real clip; that is what "coverage validity" means in the evals.
 */
export function validateEditPlan(
	plan: EditPlanOutput,
	context: PlanContext,
): PlanIssue[] {
	const issues: PlanIssue[] = [];
	const duration = context.transcript.durationSec;
	const clips = new Map(context.catalog.map((clip) => [clip.clipId, clip]));
	const words: TimedWord[] = sortedWords(context.transcript.words);
	const eps = TIME_EPSILON_SEC;

	if (plan.shots.length === 0) {
		issues.push(issue("no-shots", "The plan has no shots."));
		return issues;
	}

	plan.shots.forEach((shot, index) => {
		const label = `Shot ${index + 1}`;
		const numbers = [
			shot.vStartSec,
			shot.vEndSec,
			shot.sourceInSec,
			shot.sourceOutSec,
		];
		if (!numbers.every(Number.isFinite)) {
			issues.push(issue("bad-number", `${label} has a missing time.`, index));
			return;
		}
		const length = shot.vEndSec - shot.vStartSec;
		if (length <= eps) {
			issues.push(
				issue(
					"empty-shot",
					`${label} ends at or before it starts (${fmt(shot.vStartSec)} to ${fmt(shot.vEndSec)}).`,
					index,
				),
			);
			return;
		}
		if (shot.vEndSec > duration + eps) {
			issues.push(
				issue(
					"past-end",
					`${label} ends at ${fmt(shot.vEndSec)}, after the voiceover ends at ${fmt(duration)}.`,
					index,
				),
			);
		}
		if (length < RENDER_CONSTRAINTS.minShotSec - eps) {
			issues.push(
				issue(
					"too-short",
					`${label} lasts ${fmt(length)}; the minimum is ${fmt(RENDER_CONSTRAINTS.minShotSec)}.`,
					index,
				),
			);
		}
		if (length > RENDER_CONSTRAINTS.maxShotSec + eps) {
			issues.push(
				issue(
					"too-long",
					`${label} lasts ${fmt(length)}; the maximum is ${fmt(RENDER_CONSTRAINTS.maxShotSec)}.`,
					index,
				),
			);
		}

		const clip = clips.get(shot.clipId);
		if (!clip) {
			issues.push(
				issue(
					"unknown-clip",
					`${label} uses clip "${shot.clipId}", which isn't in the catalog.`,
					index,
				),
			);
			return;
		}
		if (
			shot.sourceInSec < -eps ||
			shot.sourceOutSec > clip.durationSec + eps ||
			shot.sourceOutSec <= shot.sourceInSec
		) {
			issues.push(
				issue(
					"source-out-of-range",
					`${label} asks for ${fmt(shot.sourceInSec)} to ${fmt(shot.sourceOutSec)} of clip "${shot.clipId}", which is ${fmt(clip.durationSec)} long.`,
					index,
				),
			);
		} else {
			const sourceLength = shot.sourceOutSec - shot.sourceInSec;
			if (Math.abs(sourceLength - length) > eps * 2) {
				issues.push(
					issue(
						"length-mismatch",
						`${label} covers ${fmt(length)} of voiceover with ${fmt(sourceLength)} of footage.`,
						index,
					),
				);
			}
			const face = faceSecondsIn(clip, shot.sourceInSec, shot.sourceOutSec);
			if (face > 0.1) {
				issues.push(
					issue(
						"face-visible",
						`${label} shows ${fmt(face)} of a segment flagged with a visible face.`,
						index,
					),
				);
			}
			const segment = segmentAt(
				clip,
				(shot.sourceInSec + shot.sourceOutSec) / 2,
			);
			if (segment?.usability === "poor") {
				issues.push(
					issue("poor-footage", `${label} uses footage marked poor.`, index),
				);
			}
		}
	});

	// Coverage: consecutive, in voiceover order, from 0 to the end.
	const timed = plan.shots
		.map((shot, index) => ({ shot, index }))
		.filter(
			({ shot }) =>
				Number.isFinite(shot.vStartSec) && Number.isFinite(shot.vEndSec),
		)
		.sort((a, b) => a.shot.vStartSec - b.shot.vStartSec);
	if (timed.length > 0) {
		const first = timed[0].shot;
		if (first.vStartSec > eps) {
			issues.push(
				issue(
					"start-gap",
					`Nothing is on screen for the first ${fmt(first.vStartSec)}.`,
					timed[0].index,
				),
			);
		}
		const last = timed[timed.length - 1].shot;
		if (last.vEndSec < duration - eps) {
			issues.push(
				issue(
					"end-gap",
					`Nothing is on screen for the last ${fmt(duration - last.vEndSec)} (from ${fmt(last.vEndSec)}).`,
					timed[timed.length - 1].index,
				),
			);
		}
		for (let i = 1; i < timed.length; i++) {
			const previous = timed[i - 1].shot;
			const current = timed[i].shot;
			const delta = current.vStartSec - previous.vEndSec;
			if (delta > eps) {
				issues.push(
					issue(
						"gap",
						`Gap of ${fmt(delta)} between shot ${timed[i - 1].index + 1} and shot ${timed[i].index + 1}, at ${fmt(previous.vEndSec)}.`,
						timed[i].index,
					),
				);
			} else if (delta < -eps) {
				issues.push(
					issue(
						"overlap",
						`Shots ${timed[i - 1].index + 1} and ${timed[i].index + 1} overlap by ${fmt(-delta)}, at ${fmt(current.vStartSec)}.`,
						timed[i].index,
					),
				);
			}
			if (isMidWord(words, current.vStartSec)) {
				issues.push(
					issue(
						"mid-word-cut",
						`The cut at ${fmt(current.vStartSec)} falls inside a word.`,
						timed[i].index,
					),
				);
			}
		}
	}

	if (plan.overlays.length > RENDER_CONSTRAINTS.maxOverlays) {
		issues.push(
			issue(
				"too-many-overlays",
				`${plan.overlays.length} text overlays; the maximum is ${RENDER_CONSTRAINTS.maxOverlays}.`,
			),
		);
	}
	plan.overlays.forEach((overlay, index) => {
		if (wordCount(overlay.text) > RENDER_CONSTRAINTS.maxOverlayWords) {
			issues.push(
				issue(
					"overlay-too-long",
					`Overlay ${index + 1} ("${overlay.text}") has more than ${RENDER_CONSTRAINTS.maxOverlayWords} words.`,
				),
			);
		}
		if (
			!(overlay.durationSec > 0) ||
			overlay.atSec < -eps ||
			overlay.atSec + overlay.durationSec > duration + eps
		) {
			issues.push(
				issue(
					"overlay-out-of-range",
					`Overlay ${index + 1} runs from ${fmt(overlay.atSec)} for ${fmt(overlay.durationSec)}, outside the voiceover.`,
				),
			);
		}
	});
	if (wordCount(plan.title) > RENDER_CONSTRAINTS.maxTitleWords) {
		issues.push(
			issue(
				"title-too-long",
				`The title has more than ${RENDER_CONSTRAINTS.maxTitleWords} words.`,
			),
		);
	}

	return issues;
}

export function errorsOnly(issues: PlanIssue[]): PlanIssue[] {
	return issues.filter((item) => item.severity === "error");
}

export function isCoverageValid(
	plan: EditPlanOutput,
	context: PlanContext,
): boolean {
	return errorsOnly(validateEditPlan(plan, context)).length === 0;
}
