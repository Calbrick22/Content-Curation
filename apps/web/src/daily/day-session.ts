import { EditorCore } from "@/core";
import { decodeAudioToFloat32 } from "@/media/audio";
import { processMediaAssets } from "@/media/processing";
import type { MediaAsset } from "@/media/types";
import { storageService } from "@/services/storage/service";
import { transcriptionService } from "@/services/transcription/service";
import { DEFAULT_TRANSCRIPTION_SAMPLE_RATE } from "@/transcription/audio";
import type { TranscriptionProgress } from "@/transcription/types";
import {
	DAY_CANVAS_SIZE,
	DAY_TRANSCRIPTION_LANGUAGE,
	DAY_TRANSCRIPTION_MODEL,
} from "./config";
import { deleteDay, listDays, saveDay, toLocalDateKey } from "./day-store";
import type { DayRecord } from "./types";

export interface VoiceRecording {
	blob: Blob;
	mimeType: string;
}

function formatDayName({ dayNumber, date }: { dayNumber: number; date: Date }) {
	const label = new Intl.DateTimeFormat("en-GB", {
		weekday: "short",
		day: "numeric",
		month: "short",
	}).format(date);
	return `Day ${dayNumber} · ${label}`;
}

/** Day records whose project still exists. Records for deleted projects are cleaned up. */
export async function listActiveDays(): Promise<DayRecord[]> {
	const [days, projects] = await Promise.all([
		listDays(),
		storageService.loadAllProjectsMetadata(),
	]);
	const projectIds = new Set(projects.map((project) => project.id));
	const active: DayRecord[] = [];
	for (const day of days) {
		if (projectIds.has(day.projectId)) {
			active.push(day);
		} else {
			await deleteDay(day.projectId);
		}
	}
	return active;
}

export async function findToday(): Promise<{
	today: DayRecord | null;
	nextDayNumber: number;
}> {
	const days = await listActiveDays();
	const todayKey = toLocalDateKey();
	const today = days.find((day) => day.date === todayKey) ?? null;
	return { today, nextDayNumber: days.length + 1 };
}

export async function startToday(): Promise<DayRecord> {
	const { today, nextDayNumber } = await findToday();
	if (today) {
		await openDay({ day: today });
		return today;
	}

	const editor = EditorCore.getInstance();
	const now = new Date();
	const projectId = await editor.project.createNewProject({
		name: formatDayName({ dayNumber: nextDayNumber, date: now }),
	});
	await editor.project.updateSettings({
		settings: { canvasSize: DAY_CANVAS_SIZE, canvasSizeMode: "preset" },
		pushHistory: false,
	});
	await editor.project.saveCurrentProject();

	return saveDay({
		projectId,
		date: toLocalDateKey(now),
		dayNumber: nextDayNumber,
		voiceover: null,
		transcript: null,
		createdAt: now.toISOString(),
		updatedAt: now.toISOString(),
	});
}

/** Makes the day's project the editor's active project. */
export async function openDay({ day }: { day: DayRecord }): Promise<void> {
	const editor = EditorCore.getInstance();
	if (editor.project.getActiveOrNull()?.metadata.id === day.projectId) return;
	await editor.project.loadProject({ id: day.projectId });
}

export function getDayClips({ day }: { day: DayRecord }): MediaAsset[] {
	return EditorCore.getInstance()
		.media.getAssets()
		.filter(
			(asset) =>
				(asset.type === "video" || asset.type === "image") &&
				asset.id !== day.voiceover?.assetId,
		);
}

export function getVoiceoverAsset({
	day,
}: {
	day: DayRecord;
}): MediaAsset | null {
	if (!day.voiceover) return null;
	return (
		EditorCore.getInstance()
			.media.getAssets()
			.find((asset) => asset.id === day.voiceover?.assetId) ?? null
	);
}

/** Imports clips into the day's project. Returns how many were added. */
export async function addClips({
	day,
	files,
}: {
	day: DayRecord;
	files: File[];
}): Promise<number> {
	await openDay({ day });
	const editor = EditorCore.getInstance();
	const processed = await processMediaAssets({ files });
	let added = 0;
	for (const asset of processed) {
		if (asset.type === "audio") continue;
		const saved = await editor.media.addMediaAsset({
			projectId: day.projectId,
			asset,
		});
		if (saved) added++;
	}
	if (added > 0) await editor.project.saveCurrentProject();
	return added;
}

export async function removeClip({
	day,
	assetId,
}: {
	day: DayRecord;
	assetId: string;
}): Promise<void> {
	await openDay({ day });
	EditorCore.getInstance().media.removeMediaAsset({
		projectId: day.projectId,
		id: assetId,
	});
}

function fileExtensionFor(mimeType: string): string {
	if (mimeType.includes("webm")) return "webm";
	if (mimeType.includes("ogg")) return "ogg";
	if (mimeType.includes("wav")) return "wav";
	return "m4a";
}

/**
 * Stores a new voiceover in the day's project, replacing any earlier take,
 * and clears the old transcript.
 */
export async function saveVoiceover({
	day,
	recording,
}: {
	day: DayRecord;
	recording: VoiceRecording;
}): Promise<DayRecord> {
	await openDay({ day });
	const editor = EditorCore.getInstance();

	// Decoding gives an exact duration; MediaRecorder's WebM files often
	// report an unknown (infinite) duration to <audio> elements.
	const { samples, sampleRate } = await decodeAudioToFloat32({
		audioBlob: recording.blob,
	});
	const durationSec = samples.length / sampleRate;
	if (durationSec < 0.5) {
		throw new Error("That recording was too short. Try again.");
	}

	const baseMimeType = recording.mimeType.split(";")[0] || "audio/webm";
	const file = new File(
		[recording.blob],
		`voiceover-day-${day.dayNumber}.${fileExtensionFor(baseMimeType)}`,
		{ type: baseMimeType, lastModified: Date.now() },
	);
	const [processed] = await processMediaAssets({ files: [file] });
	if (!processed) throw new Error("Couldn't save the recording.");

	const saved = await editor.media.addMediaAsset({
		projectId: day.projectId,
		asset: { ...processed, duration: durationSec },
	});
	if (!saved) throw new Error("Couldn't save the recording.");

	if (day.voiceover) {
		editor.media.removeMediaAsset({
			projectId: day.projectId,
			id: day.voiceover.assetId,
		});
	}
	await editor.project.saveCurrentProject();

	return saveDay({
		...day,
		voiceover: {
			assetId: saved.id,
			mimeType: baseMimeType,
			durationSec,
			recordedAt: new Date().toISOString(),
		},
		transcript: null,
	});
}

export async function transcribeVoiceover({
	day,
	onProgress,
}: {
	day: DayRecord;
	onProgress?: (progress: TranscriptionProgress) => void;
}): Promise<DayRecord> {
	await openDay({ day });
	const asset = getVoiceoverAsset({ day });
	if (!asset) throw new Error("There's no voiceover to transcribe yet.");

	onProgress?.({ status: "loading-model", progress: 0, message: "Preparing audio..." });
	const { samples } = await decodeAudioToFloat32({
		audioBlob: asset.file,
		sampleRate: DEFAULT_TRANSCRIPTION_SAMPLE_RATE,
	});

	const modelStartedAt = performance.now();
	await transcriptionService.prepare({
		modelId: DAY_TRANSCRIPTION_MODEL,
		wordTimestamps: true,
		onProgress,
	});
	const modelReadyMs = performance.now() - modelStartedAt;

	onProgress?.({ status: "transcribing", progress: 0, message: "Transcribing..." });
	const transcribeStartedAt = performance.now();
	const result = await transcriptionService.transcribe({
		audioData: samples,
		language: DAY_TRANSCRIPTION_LANGUAGE,
		modelId: DAY_TRANSCRIPTION_MODEL,
		wordTimestamps: true,
		onProgress,
	});
	const transcribeMs = performance.now() - transcribeStartedAt;

	return saveDay({
		...day,
		transcript: {
			text: result.text.trim(),
			language: result.language,
			modelId: DAY_TRANSCRIPTION_MODEL,
			words: result.words ?? [],
			segments: result.segments,
			timings: {
				modelReadyMs: Math.round(modelReadyMs),
				transcribeMs: Math.round(transcribeMs),
			},
			createdAt: new Date().toISOString(),
		},
	});
}
