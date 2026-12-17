import {
	LOCAL_MATCH_MODELS,
	LOCAL_PLANNER,
	type LocalMatchModelKey,
} from "../config";
import { fallbackOnlyPlan } from "../planner";
import { repairEditPlan } from "../repair";
import type { EditPlan } from "../schemas";
import type { PlanContext } from "../validate";
import {
	buildLocalPlan,
	type SentenceNote,
	transcriptSentences,
} from "./local-planner";
import { type ClipEmbeddings, fitSentences } from "./matching";

/** What gets embedded for each sentence. "{}" is the sentence itself. */
export const SENTENCE_TEMPLATE = "{}";

export function sentenceTexts(
	context: PlanContext,
	template = SENTENCE_TEMPLATE,
) {
	return transcriptSentences(context).map((sentence) =>
		template.replace("{}", sentence.text),
	);
}

/**
 * The on-device draft: match scores, then the planner, then the same repair
 * step a Claude plan goes through. Falls back to clips in order if anything
 * is missing or the plan can't be repaired.
 */
export function planOnDevice({
	context,
	model,
	clips,
	sentenceVectors,
}: {
	context: PlanContext;
	model: LocalMatchModelKey;
	clips: ClipEmbeddings[];
	/** One per sentence, from sentenceTexts(context). */
	sentenceVectors: number[][];
}): { plan: EditPlan; notes: SentenceNote[] } {
	const fits = fitSentences(sentenceVectors, clips, {
		logitScale: LOCAL_MATCH_MODELS[model].logitScale,
		unsureShare: LOCAL_PLANNER.unsureShare,
		unsureMargin: LOCAL_PLANNER.unsureMargin,
		dualSoftmax: LOCAL_PLANNER.dualSoftmax > 0,
	});
	const built = buildLocalPlan({ context, clips, fits });
	if (!built) {
		return {
			plan: fallbackOnlyPlan(
				context,
				"Nothing to match: no words or no clips.",
			),
			notes: [],
		};
	}
	const repaired = repairEditPlan(built.plan, context);
	if (repaired.major.length > 0) {
		return {
			plan: fallbackOnlyPlan(
				context,
				`On-device plan couldn't be repaired: ${repaired.major.join("; ")}`,
			),
			notes: [],
		};
	}
	return {
		plan: {
			...repaired.plan,
			promptVersion: `on-device:${model}`,
			origin: "on-device",
			attempts: 0,
			repairs: repaired.repairs,
			rejectedBecause: [],
		},
		notes: built.notes,
	};
}
