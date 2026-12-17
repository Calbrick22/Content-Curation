import { type NextRequest, NextResponse } from "next/server";
import {
	AnalyzeClipRequestSchema,
	type AnalyzeClipResponse,
} from "@/ai/schemas";
import { countModelCall, DailyCapError, guardAiRoute } from "../_lib/gate";
import { analyzeClip } from "../_lib/steps";

export const maxDuration = 120;

/** Describes one clip from its sampled frames (Clip Analyst). */
export async function POST(request: NextRequest) {
	const blocked = await guardAiRoute();
	if (blocked) return blocked;

	const body = AnalyzeClipRequestSchema.safeParse(
		await request.json().catch(() => null),
	);
	if (!body.success) {
		return NextResponse.json(
			{ error: "Invalid request.", issues: body.error.issues.slice(0, 5) },
			{ status: 400 },
		);
	}
	for (const frame of body.data.frames) {
		if (frame.timeSec > body.data.durationSec + 0.5) {
			return NextResponse.json(
				{ error: "A frame is past the end of the clip." },
				{ status: 400 },
			);
		}
	}

	try {
		const result = await analyzeClip(body.data, countModelCall);
		if (!result.ok) {
			const status = result.kind === "not-configured" ? 503 : 502;
			return NextResponse.json(
				{ error: result.reason, code: result.kind, usage: result.usage },
				{ status },
			);
		}
		const response: AnalyzeClipResponse = {
			description: result.description,
			usage: result.usage,
		};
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
