import { type NextRequest, NextResponse } from "next/server";
import { type PlanEditResponse, PlanEditRequestSchema } from "@/ai/schemas";
import { countModelCall, DailyCapError, guardAiRoute } from "../_lib/gate";
import { planEditWithClaude } from "../_lib/steps";

// Two high-effort calls in the worst case (the first try and the retry).
export const maxDuration = 300;

/**
 * Plans the edit (Edit Director), checked and repaired in code. Always answers
 * with a plan: if the model's plans can't be used, a simple one built in code.
 */
export async function POST(request: NextRequest) {
	const blocked = await guardAiRoute();
	if (blocked) return blocked;

	const body = PlanEditRequestSchema.safeParse(
		await request.json().catch(() => null),
	);
	if (!body.success) {
		return NextResponse.json(
			{ error: "Invalid request.", issues: body.error.issues.slice(0, 5) },
			{ status: 400 },
		);
	}
	const ids = new Set(body.data.catalog.map((clip) => clip.clipId));
	if (ids.size !== body.data.catalog.length) {
		return NextResponse.json(
			{ error: "Two clips have the same ID." },
			{ status: 400 },
		);
	}

	try {
		const response: PlanEditResponse = await planEditWithClaude(
			body.data,
			countModelCall,
		);
		return NextResponse.json(response);
	} catch (error) {
		if (error instanceof DailyCapError) {
			return NextResponse.json(
				{ error: error.message, code: "daily-cap" },
				{ status: 429 },
			);
		}
		throw error;
	}
}
