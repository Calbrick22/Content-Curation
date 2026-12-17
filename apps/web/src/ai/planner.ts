import { buildFallbackPlan } from "./fallback";
import { repairEditPlan, retryFeedback } from "./repair";
import type { EditPlan, EditPlanOutput } from "./schemas";
import type { PlanContext } from "./validate";

/** What one model call produced: a plan, or why there isn't one. */
export type PlannerAttempt =
	| { ok: true; output: EditPlanOutput }
	| { ok: false; reason: string };

/**
 * Asks the model for a plan. `previous` is set on the retry: the plan the
 * model returned last time, if any, and the problems found in it.
 */
export type CallPlanner = (input: {
	previous: { output: EditPlanOutput | null; problems: string[] } | null;
}) => Promise<PlannerAttempt>;

/**
 * The edit-planning pipeline: ask the model, repair small problems in code,
 * retry once with the list of problems if any were too big to fix, and fall
 * back to a plan built in code so there is always a draft.
 */
export async function planEdit({
	context,
	callPlanner,
	promptVersion,
}: {
	context: PlanContext;
	callPlanner: CallPlanner;
	promptVersion: string;
}): Promise<EditPlan> {
	let previous: { output: EditPlanOutput | null; problems: string[] } | null =
		null;
	let lastProblems: string[] = [];

	for (let attempt = 1; attempt <= 2; attempt++) {
		const result = await callPlanner({ previous });
		if (!result.ok) {
			lastProblems = [result.reason];
			previous = { output: null, problems: lastProblems };
			continue;
		}
		const repaired = repairEditPlan(result.output, context);
		if (repaired.major.length === 0) {
			return {
				...repaired.plan,
				promptVersion,
				origin: "model",
				attempts: attempt,
				repairs: repaired.repairs,
				rejectedBecause:
					attempt > 1 ? lastProblems.map((p) => `Attempt 1: ${p}`) : [],
			};
		}
		lastProblems = retryFeedback(result.output, context, repaired.major);
		previous = { output: result.output, problems: lastProblems };
	}

	return {
		...buildFallbackPlan(context),
		promptVersion,
		origin: "fallback",
		attempts: 2,
		repairs: [],
		rejectedBecause: lastProblems,
	};
}

/** A plan built in code only, when the AI is off or unavailable. */
export function fallbackOnlyPlan(
	context: PlanContext,
	reason: string,
): EditPlan {
	return {
		...buildFallbackPlan(context),
		promptVersion: "none",
		origin: "fallback",
		attempts: 0,
		repairs: [],
		rejectedBecause: [reason],
	};
}
