import { z } from "zod";
import {
	type AnalyzeClipRequest,
	type AnalyzeClipResponse,
	AnalyzeClipResponseSchema,
	type PlanEditRequest,
	type PlanEditResponse,
	PlanEditResponseSchema,
} from "./schemas";

/** Browser side of the AI routes. The key stays on the server. */

export type AiErrorCode =
	| "locked"
	| "not-configured"
	| "daily-cap"
	| "refusal"
	| "truncated"
	| "invalid"
	| "api-error"
	| "network"
	| "unknown";

export class AiRequestError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code: AiErrorCode,
	) {
		super(message);
	}

	/** Errors that will happen again for every clip: stop, don't carry on. */
	get stopsEverything(): boolean {
		return ["locked", "not-configured", "daily-cap", "network"].includes(
			this.code,
		);
	}
}

const ErrorBodySchema = z.object({
	error: z.string(),
	code: z.string().optional(),
});

async function postJson<T>(
	path: string,
	body: unknown,
	schema: z.ZodType<T>,
): Promise<T> {
	let response: Response;
	try {
		response = await fetch(path, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
			credentials: "same-origin",
		});
	} catch {
		throw new AiRequestError(
			"Couldn't reach the server. Check your connection.",
			0,
			"network",
		);
	}
	const json: unknown = await response.json().catch(() => null);
	if (!response.ok) {
		const parsed = ErrorBodySchema.safeParse(json);
		const code =
			(parsed.success && parsed.data.code) ||
			(response.status === 401 ? "locked" : "unknown");
		throw new AiRequestError(
			parsed.success
				? parsed.data.error
				: `The server answered ${response.status}.`,
			response.status,
			code as AiErrorCode,
		);
	}
	const parsed = schema.safeParse(json);
	if (!parsed.success) {
		throw new AiRequestError(
			"The server sent an answer this app doesn't understand.",
			response.status,
			"invalid",
		);
	}
	return parsed.data;
}

const SessionSchema = z.object({
	configured: z.boolean(),
	unlocked: z.boolean(),
	calls: z.object({ used: z.number(), cap: z.number() }).optional(),
});
export type AiSession = z.infer<typeof SessionSchema>;

export async function getAiSession(): Promise<AiSession> {
	try {
		const response = await fetch("/api/ai/session", {
			credentials: "same-origin",
		});
		const parsed = SessionSchema.safeParse(await response.json());
		if (parsed.success) return parsed.data;
	} catch {
		// Offline or no server: treat as not configured.
	}
	return { configured: false, unlocked: false };
}

export async function unlockAi(passcode: string): Promise<void> {
	await postJson(
		"/api/ai/session",
		{ passcode },
		z.object({ unlocked: z.literal(true) }),
	);
}

export function requestClipAnalysis(
	request: AnalyzeClipRequest,
): Promise<AnalyzeClipResponse> {
	return postJson("/api/ai/analyze-clip", request, AnalyzeClipResponseSchema);
}

export function requestEditPlan(
	request: PlanEditRequest,
): Promise<PlanEditResponse> {
	return postJson("/api/ai/plan-edit", request, PlanEditResponseSchema);
}
