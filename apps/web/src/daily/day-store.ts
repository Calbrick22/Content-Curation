import { IndexedDBAdapter } from "@/services/storage/indexeddb-adapter";
import type { DayRecord } from "./types";

const dayAdapter = new IndexedDBAdapter<DayRecord>({
	dbName: "daily-cut-days",
	storeName: "days",
	version: 1,
});

export function toLocalDateKey(date: Date = new Date()): string {
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

export async function listDays(): Promise<DayRecord[]> {
	const days = await dayAdapter.getAll();
	return days.sort((a, b) => a.date.localeCompare(b.date));
}

export async function getDay(projectId: string): Promise<DayRecord | null> {
	return dayAdapter.get(projectId);
}

export async function saveDay(day: DayRecord): Promise<DayRecord> {
	const saved = { ...day, updatedAt: new Date().toISOString() };
	await dayAdapter.set({ key: day.projectId, value: saved });
	return saved;
}

export async function deleteDay(projectId: string): Promise<void> {
	await dayAdapter.remove(projectId);
}
