import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type {
	BetaContentBlockParam,
	BetaMessage,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { z } from "zod";
import { AI_MODEL } from "@/ai/config";
import { estimateCostUsd } from "@/ai/cost";
import type { RuntimePrompt } from "@/ai/prompts";
import type { AiStep, AiUsage } from "@/ai/schemas";

/*
 * The one place that calls the Claude API. Server-only: the key comes from
 * the server environment (ANTHROPIC_API_KEY, or an `ant auth login` profile
 * in local development) and never reaches the browser.
 */

let client: Anthropic | null = null;

function getClient(): Anthropic {
	client ??= new Anthropic();
	return client;
}

/** For tests and the eval harness. */
export function setClaudeClient(next: Anthropic | null) {
	client = next;
}

type Checked<T> =
	| { valid: true; data: T }
	| { valid: false; error: string; text: string };

/**
 * The SDK's Zod output format, except that a reply that doesn't match the
 * schema comes back as a value instead of an exception. That way the caller
 * still gets the response, checks stop_reason first and can say what went
 * wrong (a reply cut off by max_tokens or a mid-reply refusal won't parse).
 */
function checkedZodFormat<S extends z.ZodType>(schema: S) {
	const base = betaZodOutputFormat(schema);
	return {
		type: base.type,
		schema: base.schema,
		parse(content: string): Checked<z.infer<S>> {
			let json: unknown;
			try {
				json = JSON.parse(content);
			} catch (error) {
				return {
					valid: false,
					error: `Not JSON: ${String(error)}`,
					text: content,
				};
			}
			const result = schema.safeParse(json);
			return result.success
				? { valid: true, data: result.data }
				: { valid: false, error: result.error.message, text: content };
		},
	};
}

export type StructuredResult<T> =
	| { ok: true; data: T; usage: AiUsage }
	| {
			ok: false;
			/** Plain words, safe to show the user and to feed back to the model. */
			reason: string;
			kind:
				| "refusal"
				| "truncated"
				| "invalid"
				| "api-error"
				| "not-configured";
			usage: AiUsage | null;
	  };

export function toUsage(
	step: AiStep,
	message: Pick<BetaMessage, "usage" | "model" | "stop_reason">,
	ms: number,
): AiUsage {
	const counts = {
		inputTokens: message.usage.input_tokens,
		outputTokens: message.usage.output_tokens,
		cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
		cacheWriteTokens: message.usage.cache_creation_input_tokens ?? 0,
	};
	return {
		step,
		model: AI_MODEL,
		servedBy: message.model,
		...counts,
		costUsd: estimateCostUsd(counts),
		ms: Math.round(ms),
		stopReason: message.stop_reason,
		at: new Date().toISOString(),
	};
}

/** One line per call in the server log, for cost tracking. */
function logUsage(usage: AiUsage) {
	console.info(`[ai-usage] ${JSON.stringify(usage)}`);
}

/**
 * One structured-output call: the cached system prompt first, then this
 * request's content. Uses the beta namespace for the server-side refusal
 * fallback; if the model declines, the API retries on the recommended
 * fallback model inside the same call.
 */
export async function callStructured<S extends z.ZodType>({
	step,
	prompt,
	content,
	schema,
	effort,
	maxTokens,
}: {
	step: AiStep;
	prompt: RuntimePrompt;
	content: BetaContentBlockParam[];
	schema: S;
	effort: "low" | "medium" | "high" | "xhigh" | "max";
	maxTokens: number;
}): Promise<StructuredResult<z.infer<S>>> {
	const started = performance.now();
	let message: Awaited<ReturnType<typeof requestParse<S>>>;
	try {
		message = await requestParse({
			prompt,
			content,
			schema,
			effort,
			maxTokens,
		});
	} catch (error) {
		return describeApiError(error);
	}
	const usage = toUsage(step, message, performance.now() - started);
	logUsage(usage);

	// stop_reason first: a refusal or a cut-off reply isn't a usable answer.
	if (message.stop_reason === "refusal") {
		const category = message.stop_details?.category;
		return {
			ok: false,
			kind: "refusal",
			reason: `The model declined this request${category ? ` (${category})` : ""}, and so did the fallback model.`,
			usage,
		};
	}
	if (message.stop_reason === "max_tokens") {
		return {
			ok: false,
			kind: "truncated",
			reason: `The reply was cut off at the ${maxTokens}-token limit before it was complete.`,
			usage,
		};
	}
	const parsed = message.parsed_output;
	if (!parsed) {
		return {
			ok: false,
			kind: "invalid",
			reason: `The reply had no structured output (stop reason: ${message.stop_reason}).`,
			usage,
		};
	}
	if (!parsed.valid) {
		return {
			ok: false,
			kind: "invalid",
			reason: `The reply didn't match the schema: ${parsed.error.slice(0, 500)}`,
			usage,
		};
	}
	return { ok: true, data: parsed.data, usage };
}

function requestParse<S extends z.ZodType>({
	prompt,
	content,
	schema,
	effort,
	maxTokens,
}: {
	prompt: RuntimePrompt;
	content: BetaContentBlockParam[];
	schema: S;
	effort: "low" | "medium" | "high" | "xhigh" | "max";
	maxTokens: number;
}) {
	return getClient().beta.messages.parse({
		model: AI_MODEL,
		max_tokens: maxTokens,
		betas: ["server-side-fallback-2026-07-01"],
		fallbacks: "default",
		// Stable prompt first and cached; the request's data comes after it.
		system: [
			{ type: "text", text: prompt.text, cache_control: { type: "ephemeral" } },
		],
		messages: [{ role: "user", content }],
		output_config: { effort, format: checkedZodFormat(schema) },
	});
}

function describeApiError(error: unknown): StructuredResult<never> {
	if (
		error instanceof Anthropic.AuthenticationError ||
		error instanceof Anthropic.PermissionDeniedError
	) {
		return {
			ok: false,
			kind: "not-configured",
			reason:
				"The server's Claude API key is missing or not allowed to use this model.",
			usage: null,
		};
	}
	if (error instanceof Anthropic.RateLimitError) {
		return {
			ok: false,
			kind: "api-error",
			reason:
				"The Claude API is rate limiting this key. Try again in a minute.",
			usage: null,
		};
	}
	if (error instanceof Anthropic.BadRequestError) {
		return {
			ok: false,
			kind: "api-error",
			reason: `The Claude API rejected the request: ${error.message}`,
			usage: null,
		};
	}
	if (error instanceof Anthropic.APIError) {
		return {
			ok: false,
			kind: "api-error",
			reason: `The Claude API failed (${error.status ?? "no status"}): ${error.message}`,
			usage: null,
		};
	}
	if (
		error instanceof Anthropic.AnthropicError &&
		/credential|api key|apiKey|authToken/i.test(error.message)
	) {
		return {
			ok: false,
			kind: "not-configured",
			reason: "No Claude API key is set on the server.",
			usage: null,
		};
	}
	return {
		ok: false,
		kind: "api-error",
		reason: `Calling the Claude API failed: ${String(error)}`,
		usage: null,
	};
}
