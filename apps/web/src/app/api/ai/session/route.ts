import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
	callsUsedToday,
	hasValidSession,
	isGateConfigured,
	lock,
	unlock,
} from "../_lib/gate";

/** Whether this device may use the AI routes. */
export async function GET() {
	const configured = isGateConfigured();
	const unlocked = configured && (await hasValidSession());
	return NextResponse.json({
		configured,
		unlocked,
		...(unlocked ? { calls: callsUsedToday() } : {}),
	});
}

const unlockSchema = z.object({ passcode: z.string().min(1).max(200) });

/** Checks the passcode and, if right, sets the httpOnly session cookie. */
export async function POST(request: NextRequest) {
	const body = unlockSchema.safeParse(await request.json().catch(() => null));
	if (!body.success) {
		return NextResponse.json({ error: "Send { passcode }." }, { status: 400 });
	}
	const result = await unlock(body.data.passcode);
	switch (result) {
		case "ok":
			return NextResponse.json({ unlocked: true });
		case "wrong":
			return NextResponse.json(
				{ error: "That passcode isn't right." },
				{ status: 401 },
			);
		case "locked":
			return NextResponse.json(
				{ error: "Too many wrong passcodes. Try again in an hour." },
				{ status: 429 },
			);
		case "not-configured":
			return NextResponse.json(
				{ error: "No passcode is set on the server." },
				{ status: 503 },
			);
	}
}

/** Signs this device out of the AI routes. */
export async function DELETE() {
	await lock();
	return NextResponse.json({ unlocked: false });
}
