"use client";

import {
	ArrowLeft,
	ChevronLeft,
	ChevronRight,
	Blend,
	Download,
	Loader2,
	Pause,
	Play,
	Redo2,
	Replace,
	Share,
	Undo2,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import {
	type DraftClipSource,
	ReplaceSceneTracksCommand,
	type TextElementBuilder,
} from "@/ai/apply-plan";
import { Button } from "@/components/ui/button";
import { EditorCore } from "@/core";
import { useEditor } from "@/editor/use-editor";
import { PreviewPanel } from "@/preview/components";
import { buildSubtitleTextElement } from "@/subtitles/build-subtitle-text-element";
import type { SceneTracks, TextElement } from "@/timeline";
import { cn } from "@/utils/ui";
import { mediaTimeFromSeconds, mediaTimeToSeconds } from "@/wasm";
import { DAY_CANVAS_SIZE } from "../config";
import {
	canShareFile,
	exportDay,
	getDayExport,
	shareOrDownload,
} from "../day-export";
import { getDay } from "../day-store";
import { TuningPanel } from "./tuning-panel";
import {
	hasFadeInto,
	NUDGE_SEC,
	nudgeCut,
	setFadeInto,
	setTextContent,
	swapShotClip,
	type TweakResult,
	textOf,
} from "../tweaks";
import type { DayRecord } from "../types";

const buildText: TextElementBuilder = buildSubtitleTextElement;

function clock(seconds: number): string {
	const whole = Math.max(0, seconds);
	const minutes = Math.floor(whole / 60);
	const rest = (whole - minutes * 60).toFixed(1).padStart(4, "0");
	return `${minutes}:${rest}`;
}

const toSec = (time: number) =>
	mediaTimeToSeconds({
		time: time as Parameters<typeof mediaTimeToSeconds>[0]["time"],
	});

function seek(seconds: number) {
	const editor = EditorCore.getInstance();
	editor.playback.seek({
		time: mediaTimeFromSeconds({ seconds: Math.max(0, seconds) }),
	});
}

/** Applies a tweak as one undo step. Returns the error, if any. */
function applyTweak(result: TweakResult): string | null {
	if ("error" in result) return result.error;
	const editor = EditorCore.getInstance();
	editor.command.execute({
		command: new ReplaceSceneTracksCommand(editor, result.tracks),
	});
	return null;
}

/**
 * The editor on a phone: watch the draft, then make the four small fixes
 * (swap a shot's clip, move a cut, fix a caption, scrub and play) and
 * export. The full desktop editor is one tap away for anything else.
 */
export function MobileEditor({
	projectId,
	onOpenFullEditor,
}: {
	projectId: string;
	onOpenFullEditor: () => void;
}) {
	const [day, setDay] = useState<DayRecord | null>(null);
	const [tab, setTab] = useState<"shots" | "captions">("shots");
	const [exporting, setExporting] = useState(false);

	useEffect(() => {
		void getDay(projectId).then(setDay);
	}, [projectId]);

	const tracks = useEditor(
		(editor) => editor.scenes.getActiveSceneOrNull()?.tracks ?? null,
	);
	const projectName = useEditor(
		(editor) => editor.project.getActiveOrNull()?.metadata.name ?? "",
	);
	const canUndo = useEditor((editor) => editor.command.canUndo());
	const canRedo = useEditor((editor) => editor.command.canRedo());
	const assets = useEditor((editor) => editor.media.getAssets());

	const clips: (DraftClipSource & { thumbnailUrl?: string })[] = useMemo(
		() =>
			assets
				.filter(
					(asset) =>
						(asset.type === "video" || asset.type === "image") &&
						asset.id !== day?.voiceover?.assetId,
				)
				.map((asset) => ({
					id: asset.id,
					name: asset.name,
					type: asset.type === "image" ? "image" : "video",
					durationSec: asset.duration,
					width: asset.width,
					height: asset.height,
					thumbnailUrl: asset.thumbnailUrl,
				})),
		[assets, day?.voiceover?.assetId],
	);

	const empty = !tracks || tracks.main.elements.length === 0;

	return (
		<div className="bg-background flex h-dvh flex-col overflow-hidden">
			<header className="flex items-center gap-1 border-b px-2 py-2">
				<Button asChild variant="ghost" size="icon" aria-label="Back to today">
					<Link href="/today">
						<ArrowLeft className="size-5" />
					</Link>
				</Button>
				<p className="min-w-0 flex-1 truncate text-sm font-semibold">
					{projectName}
				</p>
				<Button
					variant="ghost"
					size="icon"
					aria-label="Undo"
					disabled={!canUndo}
					onClick={() => EditorCore.getInstance().command.undo()}
				>
					<Undo2 className="size-5" />
				</Button>
				<Button
					variant="ghost"
					size="icon"
					aria-label="Redo"
					disabled={!canRedo}
					onClick={() => EditorCore.getInstance().command.redo()}
				>
					<Redo2 className="size-5" />
				</Button>
				<Button
					size="sm"
					className="ml-1 gap-1.5 rounded-full"
					disabled={empty || !day}
					onClick={() => setExporting(true)}
				>
					<Share className="size-4" />
					Export
				</Button>
			</header>

			<div
				className="h-[42dvh] min-h-48 shrink-0 p-2"
				data-testid="mobile-preview"
			>
				<PreviewPanel
					overlayControls={[]}
					overlayInstances={[]}
					onOverlayVisibilityChange={() => {}}
				/>
			</div>

			<Scrubber />

			<div className="flex gap-1 border-b px-3" role="tablist">
				{(["shots", "captions"] as const).map((name) => (
					<button
						key={name}
						type="button"
						role="tab"
						aria-selected={tab === name}
						className={cn(
							"-mb-px border-b-2 px-3 py-2 text-sm font-medium capitalize",
							tab === name
								? "border-foreground text-foreground"
								: "text-muted-foreground border-transparent",
						)}
						onClick={() => setTab(name)}
					>
						{name}
					</button>
				))}
				<button
					type="button"
					className="text-muted-foreground ml-auto py-2 text-xs underline-offset-4 hover:underline"
					onClick={onOpenFullEditor}
				>
					Full editor
				</button>
			</div>

			<div className="min-h-0 flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom)]">
				{empty || !tracks ? (
					<p className="text-muted-foreground p-4 text-sm">
						Nothing on the timeline yet. Build a draft on the{" "}
						<Link href="/today" className="underline">
							Today
						</Link>{" "}
						screen first.
					</p>
				) : tab === "shots" ? (
					<ShotList tracks={tracks} clips={clips} day={day} />
				) : (
					<CaptionList tracks={tracks} />
				)}
			</div>

			{exporting && day && (
				<ExportSheet
					day={day}
					onDayChange={setDay}
					onClose={() => setExporting(false)}
				/>
			)}
		</div>
	);
}

function Scrubber() {
	const current = useEditor((editor) =>
		toSec(editor.playback.getCurrentTime()),
	);
	const total = useEditor((editor) =>
		toSec(editor.timeline.getTotalDuration()),
	);
	const playing = useEditor((editor) => editor.playback.getIsPlaying());
	return (
		<div className="flex items-center gap-3 px-3 pb-2">
			<Button
				variant="secondary"
				size="icon"
				className="size-11 shrink-0 rounded-full"
				aria-label={playing ? "Pause" : "Play"}
				onClick={() => EditorCore.getInstance().playback.toggle()}
			>
				{playing ? <Pause className="size-5" /> : <Play className="size-5" />}
			</Button>
			<input
				type="range"
				aria-label="Scrub"
				className="accent-foreground h-11 min-w-0 flex-1"
				min={0}
				max={Math.max(total, 0.01)}
				step={1 / 30}
				value={Math.min(current, total)}
				onChange={(event) => seek(Number(event.target.value))}
			/>
			<span className="text-muted-foreground shrink-0 text-right text-xs whitespace-nowrap tabular-nums">
				{clock(current)} / {clock(total)}
			</span>
		</div>
	);
}

function ShotList({
	tracks,
	clips,
	day,
}: {
	tracks: SceneTracks;
	clips: (DraftClipSource & { thumbnailUrl?: string })[];
	day: DayRecord | null;
}) {
	const [selected, setSelected] = useState<string | null>(null);
	const [swapping, setSwapping] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const shots = tracks.main.elements;
	const clipById = new Map(clips.map((clip) => [clip.id, clip]));
	const planned = day?.draft?.plan.shots ?? [];
	// Reasons only line up while the shots are the draft's own.
	const reasonFor = (index: number, mediaId: string) =>
		planned.length === shots.length && planned[index]?.clipId === mediaId
			? planned[index].reason
			: null;

	const run = (result: TweakResult) => {
		setError(applyTweak(result));
	};

	return (
		<ol className="flex flex-col" aria-label="Shots">
			{shots.map((shot, index) => {
				const clip = clipById.get(shot.mediaId);
				const start = toSec(shot.startTime);
				const end = toSec(shot.startTime + shot.duration);
				const isSelected = selected === shot.id;
				const reason = reasonFor(index, shot.mediaId);
				const fadesIn = hasFadeInto(tracks, index);
				return (
					<li
						key={shot.id}
						className={cn("border-b", isSelected && "bg-muted/50")}
					>
						<button
							type="button"
							className="flex w-full items-center gap-3 px-3 py-2 text-left"
							aria-expanded={isSelected}
							onClick={() => {
								setSelected(isSelected ? null : shot.id);
								setSwapping(false);
								setError(null);
								seek(start);
							}}
						>
							<Thumb url={clip?.thumbnailUrl} name={clip?.name ?? shot.name} />
							<span className="min-w-0 flex-1">
								<span className="block truncate text-sm font-medium">
									{clip?.name ?? "Missing clip"}
								</span>
								<span className="text-muted-foreground block text-xs tabular-nums">
									{clock(start)}–{clock(end)} · {(end - start).toFixed(1)}s
									{fadesIn && " · fades in"}
								</span>
								{reason && (
									<span className="text-muted-foreground line-clamp-1 block text-xs">
										{reason}
									</span>
								)}
							</span>
						</button>
						{isSelected && (
							<div
								className="flex flex-col gap-3 px-3 pb-3"
								data-testid="shot-tools"
							>
								<Button
									variant="outline"
									className="h-11 gap-2"
									onClick={() => setSwapping(!swapping)}
								>
									<Replace className="size-4" />
									{swapping ? "Keep this clip" : "Swap clip"}
								</Button>
								{swapping && (
									<div
										className="grid grid-cols-4 gap-2"
										role="listbox"
										aria-label="Pick a clip"
									>
										{clips.map((option) => (
											<button
												key={option.id}
												type="button"
												role="option"
												aria-selected={option.id === shot.mediaId}
												aria-label={option.name}
												className={cn(
													"flex flex-col gap-1 rounded-md p-1 text-left",
													option.id === shot.mediaId &&
														"ring-foreground ring-2",
												)}
												onClick={() => {
													const result = swapShotClip({
														tracks,
														elementId: shot.id,
														clip: option,
														canvasSize: DAY_CANVAS_SIZE,
													});
													run(result);
													if (!("error" in result)) setSwapping(false);
												}}
											>
												<Thumb
													url={option.thumbnailUrl}
													name={option.name}
													wide
												/>
												<span className="truncate text-[11px]">
													{option.name}
												</span>
											</button>
										))}
									</div>
								)}
								{index > 0 && (
									<Button
										variant={fadesIn ? "secondary" : "outline"}
										className="h-11 gap-2"
										aria-pressed={fadesIn}
										onClick={() =>
											run(setFadeInto({ tracks, index, on: !fadesIn }))
										}
									>
										<Blend className="size-4" />
										{fadesIn
											? "Fades in from the last shot"
											: "Hard cut from the last shot"}
									</Button>
								)}
								<div className="grid grid-cols-2 gap-2 text-xs">
									<NudgeControl
										label="Cut before"
										disabled={index === 0}
										onNudge={(delta) =>
											run(
												nudgeCut({ tracks, index: index - 1, deltaSec: delta }),
											)
										}
									/>
									<NudgeControl
										label="Cut after"
										disabled={index === shots.length - 1}
										onNudge={(delta) =>
											run(nudgeCut({ tracks, index, deltaSec: delta }))
										}
									/>
								</div>
								{error && (
									<p role="alert" className="text-destructive text-sm">
										{error}
									</p>
								)}
							</div>
						)}
					</li>
				);
			})}
		</ol>
	);
}

function NudgeControl({
	label,
	disabled,
	onNudge,
}: {
	label: string;
	disabled: boolean;
	onNudge: (deltaSec: number) => void;
}) {
	return (
		<div className="flex flex-col gap-1">
			<span className="text-muted-foreground">{label}</span>
			<div className="flex gap-1">
				<Button
					variant="outline"
					className="h-11 flex-1 px-0"
					disabled={disabled}
					aria-label={`${label}: earlier`}
					onClick={() => onNudge(-NUDGE_SEC)}
				>
					<ChevronLeft className="size-4" />
					0.1s
				</Button>
				<Button
					variant="outline"
					className="h-11 flex-1 px-0"
					disabled={disabled}
					aria-label={`${label}: later`}
					onClick={() => onNudge(NUDGE_SEC)}
				>
					0.1s
					<ChevronRight className="size-4" />
				</Button>
			</div>
		</div>
	);
}

function CaptionList({ tracks }: { tracks: SceneTracks }) {
	const [error, setError] = useState<string | null>(null);
	const items = tracks.overlay
		.flatMap((track) =>
			track.type === "text"
				? (track.elements as TextElement[]).map((element) => ({
						element,
						isTitle: track.name === "Title",
					}))
				: [],
		)
		.sort((a, b) => a.element.startTime - b.element.startTime);

	if (items.length === 0) {
		return <p className="text-muted-foreground p-4 text-sm">No captions.</p>;
	}

	return (
		<ol className="flex flex-col" aria-label="Captions">
			{error && (
				<p role="alert" className="text-destructive px-3 pt-2 text-sm">
					{error}
				</p>
			)}
			{items.map(({ element, isTitle }) => {
				const text = textOf(element);
				return (
					<li
						key={`${element.id}:${text}`}
						className="flex items-center gap-3 border-b px-3 py-1.5"
					>
						<span className="text-muted-foreground w-12 shrink-0 text-xs tabular-nums">
							{isTitle ? "Title" : clock(toSec(element.startTime))}
						</span>
						<input
							className="h-10 min-w-0 flex-1 rounded-md border-0 bg-transparent px-2 text-base focus:bg-muted focus:outline-none"
							aria-label={
								isTitle
									? "Title card"
									: `Caption at ${clock(toSec(element.startTime))}`
							}
							defaultValue={text}
							enterKeyHint="done"
							onFocus={() => seek(toSec(element.startTime) + 0.05)}
							onKeyDown={(event) => {
								if (event.key === "Enter") event.currentTarget.blur();
							}}
							onBlur={(event) => {
								const next = event.currentTarget.value;
								if (next.trim() === text) return;
								setError(
									applyTweak(
										setTextContent({
											tracks:
												EditorCore.getInstance().scenes.getActiveScene().tracks,
											elementId: element.id,
											text: next,
											buildText,
											canvasSize: DAY_CANVAS_SIZE,
										}),
									),
								);
							}}
						/>
					</li>
				);
			})}
		</ol>
	);
}

function Thumb({
	url,
	name,
	wide,
}: {
	url?: string;
	name: string;
	wide?: boolean;
}) {
	return (
		<span
			className={cn(
				"bg-muted block shrink-0 overflow-hidden rounded",
				wide ? "aspect-[9/16] w-full" : "h-14 w-8",
			)}
		>
			{url && (
				// biome-ignore lint/performance/noImgElement: local data URL thumbnail
				<img src={url} alt={name} className="size-full object-cover" />
			)}
		</span>
	);
}

type ExportStage =
	| { kind: "idle" }
	| { kind: "working"; progress: number }
	| { kind: "done"; file: File; note: string | null }
	| { kind: "error"; message: string };

function ExportSheet({
	day,
	onDayChange,
	onClose,
}: {
	day: DayRecord;
	onDayChange: (day: DayRecord) => void;
	onClose: () => void;
}) {
	const [stage, setStage] = useState<ExportStage>({ kind: "idle" });

	// Offer the last export straight away if nothing changed since.
	useEffect(() => {
		void getDayExport(day.projectId).then((saved) => {
			if (!saved) return;
			const project = EditorCore.getInstance().project.getActiveOrNull();
			const changedSince =
				project &&
				project.metadata.updatedAt.getTime() > Date.parse(saved.createdAt);
			if (!changedSince) {
				setStage({
					kind: "done",
					file: new File([saved.blob], saved.fileName, { type: "video/mp4" }),
					note: "Made earlier, and nothing has changed since.",
				});
			}
		});
	}, [day.projectId]);

	const start = async () => {
		setStage({ kind: "working", progress: 0 });
		try {
			const result = await exportDay({
				day,
				onProgress: (progress) => setStage({ kind: "working", progress }),
			});
			onDayChange(result.day);
			setStage({ kind: "done", file: result.file, note: null });
		} catch (error) {
			setStage({
				kind: "error",
				message: error instanceof Error ? error.message : "Export failed.",
			});
		}
	};

	const working = stage.kind === "working";

	return (
		<div
			className="fixed inset-0 z-50 flex items-end bg-black/50"
			role="dialog"
			aria-modal="true"
			aria-label="Export"
		>
			<div className="bg-background flex max-h-[90dvh] w-full flex-col gap-4 overflow-y-auto rounded-t-2xl p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
				<div>
					<h2 className="text-lg font-semibold">Export Day {day.dayNumber}</h2>
					<p className="text-muted-foreground text-sm">
						A 1080×1920 MP4, made on this phone. Watch it through before you
						post.
					</p>
				</div>

				{stage.kind === "idle" && (
					<Button
						className="h-12 rounded-xl text-base"
						onClick={() => void start()}
					>
						Make the video
					</Button>
				)}

				{working && (
					<div
						className="flex flex-col gap-2"
						aria-live="polite"
						data-testid="export-progress"
					>
						<div className="bg-muted h-2 overflow-hidden rounded-full">
							<div
								className="bg-foreground h-full transition-[width]"
								style={{ width: `${Math.round(stage.progress * 100)}%` }}
							/>
						</div>
						<p className="text-muted-foreground flex items-center gap-2 text-sm">
							<Loader2 className="size-4 animate-spin" />
							Making the video: {Math.round(stage.progress * 100)}%. Keep this
							screen open.
						</p>
					</div>
				)}

				{stage.kind === "done" && (
					<div className="flex flex-col gap-2" data-testid="export-done">
						<p className="text-sm">
							Ready: {(stage.file.size / 1e6).toFixed(1)} MB.
							{stage.note && (
								<span className="text-muted-foreground"> {stage.note}</span>
							)}
						</p>
						<Button
							className="h-12 gap-2 rounded-xl text-base"
							onClick={() => void shareOrDownload(stage.file)}
						>
							{canShareFile(stage.file) ? (
								<>
									<Share className="size-5" />
									Share to TikTok…
								</>
							) : (
								<>
									<Download className="size-5" />
									Save the video
								</>
							)}
						</Button>
						{stage.note && (
							<Button variant="outline" onClick={() => void start()}>
								Make it again
							</Button>
						)}
					</div>
				)}

				{stage.kind === "error" && (
					<div className="flex flex-col gap-2">
						<p role="alert" className="text-destructive text-sm">
							{stage.message}
						</p>
						<Button variant="outline" onClick={() => void start()}>
							Try again
						</Button>
					</div>
				)}

				<TuningPanel day={day} disabled={working} />

				<Button
					variant="ghost"
					disabled={working}
					onClick={() => {
						if (!working) onClose();
					}}
				>
					{stage.kind === "done" ? "Done" : "Back to editing"}
				</Button>
			</div>
		</div>
	);
}
