"use client";

import Image from "next/image";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	ArrowRight,
	Loader2,
	Mic,
	Plus,
	RotateCcw,
	Square,
	X,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { exposeEditorForChecks } from "@/diagnostics/expose-editor";
import { useEditor } from "@/editor/use-editor";
import type { MediaAsset } from "@/media/types";
import type { TranscriptionProgress } from "@/transcription/types";
import { cn } from "@/utils/ui";
import { DEFAULT_LOGO_URL } from "@/site/brand";
import { MAX_VOICEOVER_SECONDS } from "../config";
import { toLocalDateKey } from "../day-store";
import { currentStreak } from "../history";
import {
	addClips,
	findToday,
	openDay,
	removeClip,
	saveVoiceover,
	startToday,
	transcribeVoiceover,
	type VoiceRecording,
} from "../day-session";
import type { DayRecord } from "../types";
import { useVoiceRecorder } from "../use-voice-recorder";
import { DraftStep } from "./draft-step";

function formatClock(seconds: number): string {
	const whole = Math.max(0, Math.floor(seconds));
	return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : "Something went wrong.";
}

export function TodayScreen() {
	const [loading, setLoading] = useState(true);
	const [day, setDay] = useState<DayRecord | null>(null);
	const [nextDayNumber, setNextDayNumber] = useState(1);
	const [pastDays, setPastDays] = useState<DayRecord[]>([]);
	const [addingCount, setAddingCount] = useState(0);
	const [savingVoice, setSavingVoice] = useState(false);
	const [transcription, setTranscription] =
		useState<TranscriptionProgress | null>(null);
	const [transcriptionError, setTranscriptionError] = useState<string | null>(
		null,
	);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const voiceoverRef = useRef<HTMLDivElement>(null);

	const assets = useEditor((editor) =>
		day && editor.project.getActiveOrNull()?.metadata.id === day.projectId
			? editor.media.getAssets()
			: [],
	);
	const clips = assets.filter(
		(asset) =>
			(asset.type === "video" || asset.type === "image") &&
			asset.id !== day?.voiceover?.assetId,
	);
	const voiceoverAsset = day?.voiceover
		? (assets.find((asset) => asset.id === day.voiceover?.assetId) ?? null)
		: null;

	useEffect(() => {
		let cancelled = false;
		exposeEditorForChecks();
		(async () => {
			try {
				const result = await findToday();
				if (result.today) await openDay({ day: result.today });
				if (cancelled) return;
				setDay(result.today);
				setNextDayNumber(result.nextDayNumber);
				setPastDays(result.days.filter((item) => item !== result.today));
			} catch (error) {
				toast.error("Couldn't load today", {
					description: errorMessage(error),
				});
			} finally {
				if (!cancelled) setLoading(false);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, []);

	const ensureDay = useCallback(async (): Promise<DayRecord> => {
		if (day) return day;
		const started = await startToday();
		setDay(started);
		return started;
	}, [day]);

	const runTranscription = useCallback(async (target: DayRecord) => {
		setTranscriptionError(null);
		setTranscription({
			status: "loading-model",
			progress: 0,
			message: "Getting ready...",
		});
		try {
			const updated = await transcribeVoiceover({
				day: target,
				onProgress: setTranscription,
			});
			setDay(updated);
		} catch (error) {
			setTranscriptionError(errorMessage(error));
		} finally {
			setTranscription(null);
		}
	}, []);

	const handleFiles = async (files: File[]) => {
		if (files.length === 0) return;
		setAddingCount(files.length);
		try {
			const target = await ensureDay();
			const added = await addClips({ day: target, files });
			if (added < files.length) {
				toast.warning(`Added ${added} of ${files.length} clips`);
			}
		} catch (error) {
			toast.error("Couldn't add clips", { description: errorMessage(error) });
		} finally {
			setAddingCount(0);
		}
	};

	const handleRecorded = async (recording: VoiceRecording) => {
		setSavingVoice(true);
		let updated: DayRecord;
		try {
			const target = await ensureDay();
			updated = await saveVoiceover({ day: target, recording });
			setDay(updated);
		} catch (error) {
			toast.error("Couldn't save the recording", {
				description: errorMessage(error),
			});
			return;
		} finally {
			setSavingVoice(false);
		}
		await runTranscription(updated);
	};

	const recorder = useVoiceRecorder({
		maxDurationSec: MAX_VOICEOVER_SECONDS,
		onRecorded: handleRecorded,
	});

	// Bring the timer and stop button into view when recording starts.
	useEffect(() => {
		if (recorder.status === "recording") {
			voiceoverRef.current?.scrollIntoView({
				behavior: "smooth",
				block: "center",
			});
		}
	}, [recorder.status]);

	const handleRemoveClip = async (asset: MediaAsset) => {
		if (!day) return;
		try {
			await removeClip({ day, assetId: asset.id });
		} catch (error) {
			toast.error("Couldn't remove clip", { description: errorMessage(error) });
		}
	};

	if (loading) {
		return (
			<div className="flex min-h-dvh items-center justify-center">
				<Loader2
					className="text-muted-foreground size-6 animate-spin"
					aria-label="Loading"
				/>
			</div>
		);
	}

	const dayNumber = day?.dayNumber ?? nextDayNumber;
	const streak = currentStreak({
		days: day ? [...pastDays, day] : pastDays,
		today: toLocalDateKey(),
	});
	const dateLabel = new Intl.DateTimeFormat("en-GB", {
		weekday: "long",
		day: "numeric",
		month: "long",
	}).format(new Date());
	const isRecording =
		recorder.status === "recording" || recorder.status === "requesting";
	const voiceBusy = isRecording || savingVoice || transcription !== null;
	const canOpenEditor =
		Boolean(day) && (clips.length > 0 || Boolean(day?.voiceover));

	return (
		<div className="bg-background min-h-dvh">
			<div className="mx-auto flex max-w-md flex-col gap-6 px-4 pt-5 pb-32">
				<header className="flex items-center justify-between">
					<div className="flex items-center gap-3">
						<Image
							src={DEFAULT_LOGO_URL}
							alt=""
							width={28}
							height={28}
							className="invert dark:invert-0"
						/>
						<div>
							<h1 className="text-xl leading-tight font-bold">
								Day {dayNumber}
							</h1>
							<p className="text-muted-foreground text-sm">{dateLabel}</p>
						</div>
					</div>
					<Link
						href="/days"
						className="flex flex-col items-end text-sm underline-offset-4 hover:underline"
					>
						<span className="font-medium" data-testid="streak">
							{streak > 0 ? `${streak}-day streak` : "Start a streak"}
						</span>
						<span className="text-muted-foreground text-xs">History</span>
					</Link>
				</header>

				<Step
					number={1}
					title="Today's clips"
					hint="The snapshots you filmed today."
				>
					<input
						ref={fileInputRef}
						type="file"
						accept="video/*,image/*"
						multiple
						className="hidden"
						data-testid="clip-input"
						onChange={(event) => {
							const files = Array.from(event.target.files ?? []);
							event.target.value = "";
							void handleFiles(files);
						}}
					/>
					{clips.length > 0 && (
						<ul className="grid grid-cols-3 gap-2" aria-label="Clips">
							{clips.map((clip) => (
								<li
									key={clip.id}
									className="bg-muted relative aspect-[9/16] overflow-hidden rounded-lg"
								>
									{clip.thumbnailUrl ? (
										// eslint-disable-next-line @next/next/no-img-element
										<img
											src={clip.thumbnailUrl}
											alt={clip.name}
											className="size-full object-cover"
										/>
									) : (
										<div className="text-muted-foreground flex size-full items-center justify-center p-2 text-center text-xs">
											{clip.name}
										</div>
									)}
									{clip.duration !== undefined && (
										<span className="absolute bottom-1.5 left-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[0.7rem] text-white tabular-nums">
											{formatClock(clip.duration)}
										</span>
									)}
									<button
										type="button"
										onClick={() => void handleRemoveClip(clip)}
										aria-label={`Remove ${clip.name}`}
										className="absolute top-1 right-1 flex size-8 items-center justify-center rounded-full bg-black/60 text-white"
									>
										<X className="size-4" />
									</button>
								</li>
							))}
						</ul>
					)}
					<Button
						variant={clips.length > 0 ? "outline" : "default"}
						className="h-12 w-full gap-2 rounded-xl text-base"
						disabled={addingCount > 0}
						onClick={() => fileInputRef.current?.click()}
					>
						{addingCount > 0 ? (
							<>
								<Loader2 className="size-4 animate-spin" />
								Adding {addingCount} {addingCount === 1 ? "clip" : "clips"}...
							</>
						) : (
							<>
								<Plus className="size-5" />
								{clips.length > 0 ? "Add more clips" : "Add clips"}
							</>
						)}
					</Button>
				</Step>

				<Step
					number={2}
					title="Voiceover"
					hint="Talk about your day. Up to 3 minutes."
				>
					{voiceoverAsset?.url && !isRecording && (
						<div className="flex flex-col gap-2">
							{/* biome-ignore lint/a11y/useMediaCaption: it's the user's own voice; the transcript is shown below */}
							<audio
								controls
								src={voiceoverAsset.url}
								className="w-full"
								data-testid="voiceover-player"
							/>
							<p className="text-muted-foreground text-xs">
								{formatClock(day?.voiceover?.durationSec ?? 0)} recorded
							</p>
						</div>
					)}

					{isRecording ? (
						<div
							ref={voiceoverRef}
							className="flex flex-col items-center gap-4 py-2"
						>
							<p
								className="text-3xl font-semibold tabular-nums"
								aria-live="polite"
							>
								{formatClock(recorder.elapsedSec)}
							</p>
							<LevelMeter level={recorder.level} />
							<button
								type="button"
								onClick={recorder.stop}
								disabled={recorder.status === "requesting"}
								aria-label="Stop recording"
								className="flex size-20 items-center justify-center rounded-full bg-red-600 text-white shadow-lg transition active:scale-95 disabled:opacity-60"
							>
								<Square className="size-7 fill-current" />
							</button>
							<p className="text-muted-foreground text-xs">
								{recorder.status === "requesting"
									? "Waiting for the microphone..."
									: "Tap to stop"}
							</p>
						</div>
					) : (
						<Button
							variant={day?.voiceover ? "outline" : "default"}
							className={cn(
								"h-14 w-full gap-2 rounded-xl text-base",
								!day?.voiceover && "bg-red-600 text-white hover:bg-red-600/90",
							)}
							disabled={voiceBusy}
							onClick={() => void recorder.start()}
						>
							{savingVoice ? (
								<>
									<Loader2 className="size-4 animate-spin" />
									Saving...
								</>
							) : day?.voiceover ? (
								<>
									<RotateCcw className="size-5" />
									Record again
								</>
							) : (
								<>
									<Mic className="size-5" />
									Record voiceover
								</>
							)}
						</Button>
					)}
					{recorder.error && (
						<p role="alert" className="text-destructive text-sm">
							{recorder.error}
						</p>
					)}
				</Step>

				<Step
					number={3}
					title="Transcript"
					hint="Used to match your clips to what you say."
				>
					{transcription ? (
						<div className="flex flex-col gap-2" aria-live="polite">
							<div className="flex items-center gap-2 text-sm">
								<Loader2 className="size-4 animate-spin" />
								{transcription.message ??
									(transcription.status === "loading-model"
										? "Loading speech model..."
										: "Transcribing...")}
							</div>
							<div className="bg-muted h-1.5 overflow-hidden rounded-full">
								<div
									className="bg-foreground h-full transition-[width]"
									style={{ width: `${Math.round(transcription.progress)}%` }}
								/>
							</div>
						</div>
					) : isRecording || savingVoice ? (
						<p className="text-muted-foreground text-sm">
							A new transcript appears when you finish recording.
						</p>
					) : day?.transcript ? (
						<div className="flex flex-col gap-3" data-testid="transcript">
							<ol className="flex flex-col gap-2">
								{day.transcript.segments.map((segment) => (
									<li
										key={`${segment.start}-${segment.text}`}
										className="flex gap-3 text-sm"
									>
										<span className="text-muted-foreground w-9 shrink-0 tabular-nums">
											{formatClock(segment.start)}
										</span>
										<span>{segment.text}</span>
									</li>
								))}
							</ol>
							<p
								className="text-muted-foreground text-xs"
								data-testid="transcript-stats"
							>
								{day.transcript.words.length} words with timings
								{day.transcript.timings &&
									` · model ready in ${(day.transcript.timings.modelReadyMs / 1000).toFixed(1)} s, transcribed in ${(day.transcript.timings.transcribeMs / 1000).toFixed(1)} s`}
							</p>
						</div>
					) : transcriptionError ? (
						<div className="flex flex-col gap-2">
							<p role="alert" className="text-destructive text-sm">
								Transcription failed: {transcriptionError}
							</p>
							{day && (
								<Button
									variant="outline"
									onClick={() => void runTranscription(day)}
								>
									Try again
								</Button>
							)}
						</div>
					) : (
						<p className="text-muted-foreground text-sm">
							Appears here after you record.
						</p>
					)}
				</Step>

				<Step
					number={4}
					title="Draft"
					hint="Picks a clip for each moment of your voiceover."
				>
					<DraftStep
						day={day}
						clips={clips}
						onDayChange={setDay}
						disabled={voiceBusy}
					/>
				</Step>
			</div>

			<div
				className={cn(
					"bg-background/95 fixed inset-x-0 bottom-0 border-t backdrop-blur",
					// Out of the way of the stop button while recording.
					isRecording && "hidden",
				)}
			>
				<div className="mx-auto max-w-md px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
					{canOpenEditor && day ? (
						<Button asChild className="h-12 w-full gap-2 rounded-xl text-base">
							<Link href={`/editor/${day.projectId}`}>
								{day.draft?.appliedAt ? "Review and export" : "Open in editor"}
								<ArrowRight className="size-5" />
							</Link>
						</Button>
					) : (
						<Button disabled className="h-12 w-full rounded-xl text-base">
							Add clips or a voiceover to continue
						</Button>
					)}
				</div>
			</div>
		</div>
	);
}

function Step({
	number,
	title,
	hint,
	children,
}: {
	number: number;
	title: string;
	hint: string;
	children: React.ReactNode;
}) {
	return (
		<section className="flex flex-col gap-3" aria-labelledby={`step-${number}`}>
			<div className="flex items-baseline gap-2">
				<span className="bg-foreground text-background flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold">
					{number}
				</span>
				<div>
					<h2 id={`step-${number}`} className="font-semibold">
						{title}
					</h2>
					<p className="text-muted-foreground text-sm">{hint}</p>
				</div>
			</div>
			{children}
		</section>
	);
}

function LevelMeter({ level }: { level: number }) {
	const bars = 24;
	return (
		<div
			className="flex h-10 items-center gap-1"
			aria-hidden
			data-testid="level-meter"
			data-level={level.toFixed(2)}
		>
			{Array.from({ length: bars }, (_, index) => {
				const distance = Math.abs(index - (bars - 1) / 2) / (bars / 2);
				const height = Math.max(0.12, level * (1 - distance * 0.7));
				return (
					<span
						// biome-ignore lint/suspicious/noArrayIndexKey: fixed set of bars
						key={index}
						className="w-1.5 rounded-full bg-red-600 transition-[height] duration-75"
						style={{ height: `${Math.round(height * 100)}%` }}
					/>
				);
			})}
		</div>
	);
}
