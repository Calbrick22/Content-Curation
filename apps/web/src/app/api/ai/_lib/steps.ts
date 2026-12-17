import { normalizeClipAnalysis } from "@/ai/clip-description";
import {
	CLIP_ANALYSIS_EFFORT,
	CLIP_ANALYSIS_MAX_TOKENS,
	EDIT_PLANNING_EFFORT,
	EDIT_PLANNING_MAX_TOKENS,
} from "@/ai/config";
import { type CallPlanner, fallbackOnlyPlan, planEdit } from "@/ai/planner";
import { CLIP_ANALYST_PROMPT, EDIT_DIRECTOR_PROMPT } from "@/ai/prompts";
import {
	type AiUsage,
	type AnalyzeClipRequest,
	ClipAnalysisOutputSchema,
	type ClipDescription,
	type EditPlan,
	EditPlanOutputSchema,
	type PlanEditRequest,
} from "@/ai/schemas";
import { callStructured, type StructuredResult } from "./claude";
import {
	clipAnalysisContent,
	editPlanningContent,
	fromAliasedPlan,
} from "./messages";

/** Called before each model call; throws to stop (the daily cap). */
export type BeforeCall = () => void;

export async function analyzeClip(
	request: AnalyzeClipRequest,
	beforeCall: BeforeCall = () => {},
): Promise<
	| { ok: true; description: ClipDescription; usage: AiUsage }
	| Extract<StructuredResult<never>, { ok: false }>
> {
	beforeCall();
	const result = await callStructured({
		step: "clip-analysis",
		prompt: CLIP_ANALYST_PROMPT,
		content: clipAnalysisContent(request),
		schema: ClipAnalysisOutputSchema,
		effort: CLIP_ANALYSIS_EFFORT,
		maxTokens: CLIP_ANALYSIS_MAX_TOKENS,
	});
	if (!result.ok) return result;
	return {
		ok: true,
		description: normalizeClipAnalysis(result.data, {
			clipId: request.clipId,
			durationSec: request.durationSec,
			promptVersion: CLIP_ANALYST_PROMPT.version,
		}),
		usage: result.usage,
	};
}

/**
 * Edit planning with Claude, wrapped in validation, repair, one retry and
 * the fallback. Always returns a plan; `usage` lists every model call made.
 */
export async function planEditWithClaude(
	request: PlanEditRequest,
	beforeCall: BeforeCall = () => {},
): Promise<{ plan: EditPlan; usage: AiUsage[] }> {
	const usage: AiUsage[] = [];
	const callPlanner: CallPlanner = async ({ previous }) => {
		beforeCall();
		const result = await callStructured({
			step: "edit-planning",
			prompt: EDIT_DIRECTOR_PROMPT,
			content: editPlanningContent({
				transcript: request.transcript,
				catalog: request.catalog,
				previous,
			}),
			schema: EditPlanOutputSchema,
			effort: EDIT_PLANNING_EFFORT,
			maxTokens: EDIT_PLANNING_MAX_TOKENS,
		});
		if (result.usage) usage.push(result.usage);
		if (!result.ok) {
			// Not worth a retry: the same request would fail the same way.
			if (result.kind === "not-configured" || result.kind === "api-error") {
				throw new PlannerUnavailableError(result.reason);
			}
			return { ok: false, reason: result.reason };
		}
		return { ok: true, output: fromAliasedPlan(result.data, request.catalog) };
	};
	const context = { transcript: request.transcript, catalog: request.catalog };
	try {
		const plan = await planEdit({
			context,
			callPlanner,
			promptVersion: EDIT_DIRECTOR_PROMPT.version,
		});
		return { plan, usage };
	} catch (error) {
		if (error instanceof PlannerUnavailableError) {
			return { plan: fallbackOnlyPlan(context, error.message), usage };
		}
		throw error;
	}
}

class PlannerUnavailableError extends Error {}
