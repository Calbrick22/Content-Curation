import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { webEnv } from "@/env/web";

/*
 * A shared-secret passcode in front of the AI routes, and a daily cap on
 * model calls. The deploy URL is public and the routes spend money on my key.
 */

export const GATE_COOKIE = "daily_cut_ai";
const COOKIE_MAX_AGE_SEC = 60 * 60 * 24 * 365;

/**
 * The cookie holds an HMAC of a fixed label keyed by the passcode, not the
 * passcode itself. Changing the passcode signs every device out.
 */
async function tokenFor(passcode: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(passcode),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign(
		"HMAC",
		key,
		new TextEncoder().encode("daily-cut-ai-gate-v1"),
	);
	return Buffer.from(signature).toString("base64url");
}

/** Compares in time that doesn't depend on where the strings differ. */
function sameString(a: string, b: string): boolean {
	const length = Math.max(a.length, b.length);
	let diff = a.length ^ b.length;
	for (let i = 0; i < length; i++) {
		diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
	}
	return diff === 0;
}

export function isGateConfigured(): boolean {
	return Boolean(webEnv.DAILY_CUT_PASSCODE);
}

export async function hasValidSession(): Promise<boolean> {
	const passcode = webEnv.DAILY_CUT_PASSCODE;
	if (!passcode) return false;
	const cookie = (await cookies()).get(GATE_COOKIE)?.value;
	if (!cookie) return false;
	return sameString(cookie, await tokenFor(passcode));
}

// Wrong passcodes: a few tries per hour per server instance, to slow guessing.
const FAILED_ATTEMPT_LIMIT = 10;
let failedAttempts: { windowStart: number; count: number } = {
	windowStart: Date.now(),
	count: 0,
};

export type UnlockResult = "ok" | "wrong" | "locked" | "not-configured";

export async function unlock(attempt: string): Promise<UnlockResult> {
	const passcode = webEnv.DAILY_CUT_PASSCODE;
	if (!passcode) return "not-configured";
	if (Date.now() - failedAttempts.windowStart > 60 * 60 * 1000) {
		failedAttempts = { windowStart: Date.now(), count: 0 };
	}
	if (failedAttempts.count >= FAILED_ATTEMPT_LIMIT) return "locked";
	if (!sameString(attempt, passcode)) {
		failedAttempts.count++;
		return "wrong";
	}
	(await cookies()).set(GATE_COOKIE, await tokenFor(passcode), {
		httpOnly: true,
		secure: process.env.NODE_ENV === "production",
		sameSite: "strict",
		path: "/api/ai",
		maxAge: COOKIE_MAX_AGE_SEC,
	});
	return "ok";
}

export async function lock() {
	(await cookies()).delete({ name: GATE_COOKIE, path: "/api/ai" });
}

/**
 * Model calls per UTC day. Kept in memory, so it is per server instance and
 * resets on restart: a guard against a runaway loop or a leaked passcode,
 * not exact accounting. Phase 5 can move it to a shared store.
 */
let callsToday: { day: string; count: number } = { day: "", count: 0 };

export class DailyCapError extends Error {
	constructor(cap: number) {
		super(
			`The daily limit of ${cap} AI calls has been reached. It resets at midnight UTC.`,
		);
	}
}

export function countModelCall() {
	const day = new Date().toISOString().slice(0, 10);
	if (callsToday.day !== day) callsToday = { day, count: 0 };
	const cap = webEnv.DAILY_CUT_AI_DAILY_CAP;
	if (callsToday.count >= cap) throw new DailyCapError(cap);
	callsToday.count++;
}

export function callsUsedToday(): { used: number; cap: number } {
	const day = new Date().toISOString().slice(0, 10);
	return {
		used: callsToday.day === day ? callsToday.count : 0,
		cap: webEnv.DAILY_CUT_AI_DAILY_CAP,
	};
}

/**
 * Runs before every AI route. Returns a response to send instead when the
 * request may not go ahead.
 */
export async function guardAiRoute(): Promise<NextResponse | null> {
	if (!isGateConfigured()) {
		return NextResponse.json(
			{
				error:
					"The AI draft isn't set up on this server (no passcode configured).",
				code: "not-configured",
			},
			{ status: 503 },
		);
	}
	if (!(await hasValidSession())) {
		return NextResponse.json(
			{ error: "Enter the passcode to use the AI draft.", code: "locked" },
			{ status: 401 },
		);
	}
	return null;
}
