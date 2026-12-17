import type { DayRecord } from "./types";

/** A day counts towards the streak once its voiceover is recorded. */
export function dayCounts(day: DayRecord): boolean {
	return Boolean(day.voiceover) || Boolean(day.exportedAt);
}

function addDays(dateKey: string, days: number): string {
	const [year, month, date] = dateKey.split("-").map(Number);
	const next = new Date(Date.UTC(year, month - 1, date + days));
	return next.toISOString().slice(0, 10);
}

/**
 * Days in a row with a recording, ending today. Today not done yet doesn't
 * break it: the streak runs to yesterday until midnight.
 */
export function currentStreak({
	days,
	today,
}: {
	days: DayRecord[];
	/** Local date, YYYY-MM-DD. */
	today: string;
}): number {
	const done = new Set(days.filter(dayCounts).map((day) => day.date));
	let cursor = done.has(today) ? today : addDays(today, -1);
	let streak = 0;
	while (done.has(cursor)) {
		streak++;
		cursor = addDays(cursor, -1);
	}
	return streak;
}

export function longestStreak(days: DayRecord[]): number {
	const dates = [
		...new Set(days.filter(dayCounts).map((day) => day.date)),
	].sort();
	let best = 0;
	let run = 0;
	let previous: string | null = null;
	for (const date of dates) {
		run = previous && addDays(previous, 1) === date ? run + 1 : 1;
		best = Math.max(best, run);
		previous = date;
	}
	return best;
}
