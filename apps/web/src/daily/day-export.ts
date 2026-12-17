import { DRAFT_FPS } from "@/ai/apply-plan";
import { EditorCore } from "@/core";
import { downloadBuffer } from "@/export";
import { IndexedDBAdapter } from "@/services/storage/indexeddb-adapter";
import { getDay, saveDay } from "./day-store";
import type { DayRecord } from "./types";

/** The latest finished video for each day, kept on the device. */
export interface DayExport {
	projectId: string;
	blob: Blob;
	fileName: string;
	createdAt: string;
}

const exportAdapter = new IndexedDBAdapter<DayExport>({
	dbName: "daily-cut-exports",
	storeName: "exports",
	version: 1,
});

export function exportFileName(day: DayRecord): string {
	return `daily-cut-day-${day.dayNumber}-${day.date}.mp4`;
}

export async function getDayExport(
	projectId: string,
): Promise<DayExport | null> {
	return exportAdapter.get(projectId);
}

/**
 * Renders the day's timeline to a 1080x1920 MP4 on the device and keeps it
 * with the day, replacing any earlier export.
 */
export async function exportDay({
	day,
	onProgress,
}: {
	day: DayRecord;
	onProgress?: (progress: number) => void;
}): Promise<{ day: DayRecord; file: File }> {
	const editor = EditorCore.getInstance();
	const unsubscribe = editor.project.subscribe(() => {
		onProgress?.(editor.project.getExportState().progress);
	});
	try {
		await editor.project.saveCurrentProject();
		const result = await editor.project.export({
			options: {
				format: "mp4",
				quality: "high",
				fps: DRAFT_FPS,
				includeAudio: true,
			},
		});
		if (result.cancelled) throw new Error("Export cancelled.");
		if (!result.success || !result.buffer) {
			throw new Error(
				result.error ?? "The video couldn't be made on this device.",
			);
		}
		const fileName = exportFileName(day);
		const blob = new Blob([result.buffer], { type: "video/mp4" });
		await exportAdapter.set({
			key: day.projectId,
			value: {
				projectId: day.projectId,
				blob,
				fileName,
				createdAt: new Date().toISOString(),
			},
		});
		const latest = (await getDay(day.projectId)) ?? day;
		const saved = await saveDay({
			...latest,
			exportedAt: new Date().toISOString(),
		});
		return {
			day: saved,
			file: new File([blob], fileName, { type: "video/mp4" }),
		};
	} finally {
		unsubscribe();
		editor.project.clearExportState();
	}
}

export function canShareFile(file: File): boolean {
	return (
		typeof navigator !== "undefined" &&
		typeof navigator.canShare === "function" &&
		navigator.canShare({ files: [file] })
	);
}

/**
 * Opens the phone's share sheet (TikTok, Photos, Files...) where the browser
 * can share files; otherwise downloads the video. Must run from a tap.
 */
export async function shareOrDownload(
	file: File,
): Promise<"shared" | "downloaded" | "dismissed"> {
	if (canShareFile(file)) {
		try {
			await navigator.share({ files: [file], title: file.name });
			return "shared";
		} catch (error) {
			if (error instanceof DOMException && error.name === "AbortError") {
				return "dismissed";
			}
			// Fall through to a download if sharing fails for another reason.
		}
	}
	downloadBuffer({
		buffer: await file.arrayBuffer(),
		filename: file.name,
		mimeType: file.type,
	});
	return "downloaded";
}
