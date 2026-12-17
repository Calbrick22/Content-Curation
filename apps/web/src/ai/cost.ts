import { MODEL_PRICING_PER_MTOK } from "./config";
import type { AiUsage } from "./schemas";

/** Estimated USD for one call's tokens, at AI_MODEL's prices. */
export function estimateCostUsd({
	inputTokens,
	outputTokens,
	cacheReadTokens,
	cacheWriteTokens,
}: Pick<
	AiUsage,
	"inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens"
>): number {
	const p = MODEL_PRICING_PER_MTOK;
	return (
		(inputTokens * p.input +
			outputTokens * p.output +
			cacheReadTokens * p.cacheRead +
			cacheWriteTokens * p.cacheWrite) /
		1_000_000
	);
}

export interface UsageSummary {
	calls: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	costUsd: number;
	ms: number;
}

export function summarizeUsage(usage: AiUsage[]): UsageSummary {
	return usage.reduce<UsageSummary>(
		(sum, call) => ({
			calls: sum.calls + 1,
			inputTokens: sum.inputTokens + call.inputTokens,
			outputTokens: sum.outputTokens + call.outputTokens,
			cacheReadTokens: sum.cacheReadTokens + call.cacheReadTokens,
			cacheWriteTokens: sum.cacheWriteTokens + call.cacheWriteTokens,
			costUsd: sum.costUsd + call.costUsd,
			ms: sum.ms + call.ms,
		}),
		{
			calls: 0,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			costUsd: 0,
			ms: 0,
		},
	);
}
