import {
	buildDraftWithAi,
	buildDraftWithoutAi,
	type DraftProgress,
	type DraftResult,
} from "@/ai/build-draft";
import {
	applyDraftToTimeline,
	timelineHasContent,
	tracksFingerprint,
} from "@/ai/apply-plan";
import { buildDraftOnDevice } from "@/ai/local/build-on-device";
import type { TimedTranscript } from "@/ai/schemas";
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
import type { DayDraft, DayRecord } from "./types";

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
	days: DayRecord[];
}> {
	const days = await listActiveDays();
	const todayKey = toLocalDateKey();
	const today = days.find((day) => day.date === todayKey) ?? null;
	return { today, nextDayNumber: days.length + 1, days };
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

	onProgress?.({
		status: "loading-model",
		progress: 0,
		message: "Preparing audio...",
	});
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

	onProgress?.({
		status: "transcribing",
		progress: 0,
		message: "Transcribing...",
	});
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

/** Identifies the clips and voiceover a draft was built from. */
export function draftInputsKey({
	day,
	clips,
}: {
	day: DayRecord;
	clips: MediaAsset[];
}): string {
	return [
		clips.map((clip) => clip.id).join(","),
		day.voiceover?.assetId ?? "",
		day.transcript?.createdAt ?? "",
	].join("|");
}

export function isDraftCurrent({
	day,
	clips,
}: {
	day: DayRecord;
	clips: MediaAsset[];
}): boolean {
	return (
		Boolean(day.draft) &&
		day.draft?.inputsKey === draftInputsKey({ day, clips })
	);
}

function dayTranscript(day: DayRecord): TimedTranscript {
	if (!day.voiceover || !day.transcript) {
		throw new Error("Record and transcribe a voiceover first.");
	}
	return {
		durationSec: day.voiceover.durationSec,
		words: day.transcript.words,
	};
}

/**
 * Builds the day's draft plan and saves it with the AI usage. With
 * `useAi: false` the plan is made in code (clips in order).
 */
export type DraftMode = "on-device" | "claude" | "simple";

export async function buildDayDraft({
	day,
	mode,
	reason = "Simple draft chosen.",
	onProgress,
}: {
	day: DayRecord;
	/** on-device: matching model on the phone. claude: the paid API. simple: clips in order. */
	mode: DraftMode;
	reason?: string;
	onProgress?: (progress: DraftProgress) => void;
}): Promise<DayRecord> {
	await openDay({ day });
	const clips = getDayClips({ day });
	if (clips.length === 0) throw new Error("Add some clips first.");
	const transcript = dayTranscript(day);
	const result: DraftResult =
		mode === "on-device"
			? await buildDraftOnDevice({ clips, transcript, onProgress })
			: mode === "claude"
				? await buildDraftWithAi({ clips, transcript, onProgress })
				: buildDraftWithoutAi({ clips, transcript, reason });
	const draft: DayDraft = {
		plan: result.plan,
		catalog: result.catalog,
		inputsKey: draftInputsKey({ day, clips }),
		notices: result.notices,
		notes: result.notes,
		createdAt: new Date().toISOString(),
	};
	const saved = await saveDay({
		...day,
		draft,
		aiUsage: [...(day.aiUsage ?? []), ...result.usage],
	});
	return applyDayDraft({ day: saved });
}

/**
 * True when rebuilding would throw away work: the timeline has something on
 * it that isn't the last draft exactly as it was laid out.
 */
export function hasTimelineTweaks({ day }: { day: DayRecord }): boolean {
	const editor = EditorCore.getInstance();
	const project = editor.project.getActiveOrNull();
	if (!project || project.metadata.id !== day.projectId) return false;
	if (!timelineHasContent(editor)) return false;
	return (
		tracksFingerprint(editor.scenes.getActiveScene().tracks) !==
		day.draft?.appliedFingerprint
	);
}

/**
 * Lays the day's draft out on its timeline (replacing what was there, as one
 * undoable step) and saves the project.
 */
export async function applyDayDraft({
	day,
}: {
	day: DayRecord;
}): Promise<DayRecord> {
	await openDay({ day });
	const draft = day.draft;
	const voice = getVoiceoverAsset({ day });
	if (!draft || !voice || !day.voiceover || !day.transcript) {
		throw new Error("Build a draft first.");
	}
	const editor = EditorCore.getInstance();
	const tracks = applyDraftToTimeline({
		editor,
		input: {
			plan: draft.plan,
			clips: getDayClips({ day }).map((clip) => ({
				id: clip.id,
				name: clip.name,
				type: clip.type === "image" ? "image" : "video",
				durationSec: clip.duration,
				width: clip.width,
				height: clip.height,
			})),
			voiceover: {
				id: voice.id,
				name: voice.name,
				durationSec: day.voiceover.durationSec,
			},
			words: day.transcript.words,
			dayLabel: `Day ${day.dayNumber}`,
			canvasSize: DAY_CANVAS_SIZE,
		},
	});
	await editor.project.saveCurrentProject();
	return saveDay({
		...day,
		draft: {
			...draft,
			appliedAt: new Date().toISOString(),
			appliedFingerprint: tracksFingerprint(tracks),
		},
	});
}
