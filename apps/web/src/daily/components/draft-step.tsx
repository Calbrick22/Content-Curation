"use client";

import { useEffect, useState } from "react";
import { Loader2, Lock, Sparkles } from "lucide-react";
import { AiRequestError, getAiSession, unlockAi } from "@/ai/api-client";
import { LOCAL_MATCH_MODEL, LOCAL_MATCH_MODELS } from "@/ai/config";
import { AiUnavailableError, type DraftProgress } from "@/ai/build-draft";
import { summarizeUsage } from "@/ai/cost";
import type { AiStep } from "@/ai/schemas";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { MediaAsset } from "@/media/types";
import {
	applyDayDraft,
	buildDayDraft,
	type DraftMode,
	hasTimelineTweaks,
	isDraftCurrent,
} from "../day-session";
import { footageTip, matchSummary, storyboard } from "../draft-summary";
import type { DayRecord } from "../types";

type Blocked = { reason: "locked" | "not-configured"; message: string } | null;

function clock(seconds: number): string {
	const whole = Math.max(0, seconds);
	const minutes = Math.floor(whole / 60);
	const rest = (whole - minutes * 60).toFixed(1).padStart(4, "0");
	return `${minutes}:${rest}`;
}

function progressText(progress: DraftProgress): string {
	switch (progress.stage) {
		case "checking":
			return "Getting ready...";
		case "downloading": {
			const mb = (bytes: number) => Math.round(bytes / 1e6);
			return progress.total > 0
				? `Downloading the matching model (only once): ${mb(progress.loaded)} of ${mb(progress.total)} MB`
				: "Loading the matching model...";
		}
		case "analysing":
			return `Looking at your clips: ${progress.done} of ${progress.total}${progress.cached ? ` (${progress.cached} seen before)` : ""}`;
		case "planning":
			return "Matching clips to what you said...";
	}
}

export function DraftStep({
	day,
	clips,
	onDayChange,
	disabled,
}: {
	day: DayRecord | null;
	clips: MediaAsset[];
	onDayChange: (day: DayRecord) => void;
	disabled: boolean;
}) {
	const [progress, setProgress] = useState<DraftProgress | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [blocked, setBlocked] = useState<Blocked>(null);
	const [passcode, setPasscode] = useState("");
	const [unlocking, setUnlocking] = useState(false);

	const ready = Boolean(day?.transcript) && clips.length > 0;
	// Claude is offered only when the server has a key for it.
	const [claudeAvailable, setClaudeAvailable] = useState(false);
	useEffect(() => {
		let live = true;
		getAiSession()
			.then((session) => live && setClaudeAvailable(session.configured))
			.catch(() => {});
		return () => {
			live = false;
		};
	}, []);
	const building = progress !== null;

	const build = async ({
		mode,
		reason,
	}: {
		mode: DraftMode;
		reason?: string;
	}) => {
		if (!day) return;
		if (
			hasTimelineTweaks({ day }) &&
			!window.confirm(
				"Rebuilding replaces the timeline, including changes you made in the editor. Rebuild anyway?",
			)
		) {
			return;
		}
		setError(null);
		setBlocked(null);
		setProgress({ stage: "checking" });
		try {
			onDayChange(
				await buildDayDraft({ day, mode, reason, onProgress: setProgress }),
			);
		} catch (caught) {
			if (caught instanceof AiUnavailableError && caught.reason !== "other") {
				setBlocked({ reason: caught.reason, message: caught.message });
			} else {
				setError(
					caught instanceof Error ? caught.message : "Something went wrong.",
				);
			}
		} finally {
			setProgress(null);
		}
	};

	const [applying, setApplying] = useState(false);
	const layOut = async () => {
		if (!day) return;
		setError(null);
		setApplying(true);
		try {
			onDayChange(await applyDayDraft({ day }));
		} catch (caught) {
			setError(
				caught instanceof Error
					? caught.message
					: "Couldn't lay out the draft.",
			);
		} finally {
			setApplying(false);
		}
	};

	const handleUnlock = async (event: React.FormEvent) => {
		event.preventDefault();
		setUnlocking(true);
		setError(null);
		try {
			await unlockAi(passcode);
			setPasscode("");
			await build({ mode: "claude" });
		} catch (caught) {
			setError(
				caught instanceof AiRequestError ? caught.message : "Couldn't unlock.",
			);
		} finally {
			setUnlocking(false);
		}
	};

	const draft = day?.draft ?? null;
	const stale = draft && day ? !isDraftCurrent({ day, clips }) : false;
	const clipNames = new Map(clips.map((clip) => [clip.id, clip.name]));
	const tip =
		draft && day?.voiceover
			? footageTip({
					clips: clips.map((clip) => ({
						type: clip.type,
						durationSec: clip.duration,
					})),
					voiceoverSec: day.voiceover.durationSec,
				})
			: null;

	return (
		<div className="flex flex-col gap-3">
			{building ? (
				<div
					className="flex items-center gap-2 text-sm"
					aria-live="polite"
					data-testid="draft-progress"
				>
					<Loader2 className="size-4 animate-spin" />
					{progressText(progress)}
				</div>
			) : blocked?.reason === "locked" ? (
				<form
					className="flex flex-col gap-2"
					onSubmit={(event) => void handleUnlock(event)}
				>
					<label
						htmlFor="ai-passcode"
						className="flex items-center gap-1.5 text-sm font-medium"
					>
						<Lock className="size-3.5" />
						Passcode for the AI draft
					</label>
					<div className="flex gap-2">
						<Input
							id="ai-passcode"
							type="password"
							autoComplete="current-password"
							value={passcode}
							onChange={(event) => setPasscode(event.target.value)}
							className="h-11"
						/>
						<Button
							type="submit"
							className="h-11"
							disabled={!passcode || unlocking}
						>
							{unlocking ? (
								<Loader2 className="size-4 animate-spin" />
							) : (
								"Unlock"
							)}
						</Button>
					</div>
					<p className="text-muted-foreground text-xs">
						Asked once on each device.
					</p>
				</form>
			) : (
				<Button
					className="h-12 w-full gap-2 rounded-xl text-base"
					variant={draft && !stale ? "outline" : "default"}
					disabled={!ready || disabled}
					onClick={() => void build({ mode: "on-device" })}
				>
					<Sparkles className="size-5" />
					{draft ? "Rebuild my draft" : "Build my draft"}
				</Button>
			)}

			{!building && !blocked && (
				<p className="text-muted-foreground text-xs">
					Matches clips to your words on this phone. Nothing is uploaded or
					charged. The first time downloads a{" "}
					{LOCAL_MATCH_MODELS[LOCAL_MATCH_MODEL].downloadMb} MB model.
					{claudeAvailable && ready && (
						<>
							{" "}
							<button
								type="button"
								className="underline"
								disabled={disabled}
								onClick={() => void build({ mode: "claude" })}
							>
								Use Claude instead (paid)
							</button>
						</>
					)}
				</p>
			)}

			{!ready && !draft && (
				<p className="text-muted-foreground text-sm">
					Needs clips and a transcript.
				</p>
			)}

			{blocked && !building && (
				<div className="flex flex-col gap-2">
					{blocked.reason === "not-configured" && (
						<p className="text-muted-foreground text-sm">{blocked.message}</p>
					)}
					<Button
						variant="outline"
						onClick={() =>
							void build({ mode: "simple", reason: blocked.message })
						}
					>
						Build a simple draft instead
					</Button>
				</div>
			)}

			{error && (
				<p role="alert" className="text-destructive text-sm">
					{error}
				</p>
			)}

			{draft && !building && (
				<div
					className="flex flex-col gap-3 rounded-xl border p-3"
					data-testid="draft"
				>
					<div className="flex items-start justify-between gap-2">
						<div>
							<p className="font-semibold">
								{draft.plan.title || "Untitled draft"}
							</p>
							<p
								className="text-muted-foreground text-xs"
								data-testid="draft-summary"
							>
								{draft.plan.origin === "model"
									? "Claude draft"
									: draft.plan.origin === "on-device"
										? "On-device draft"
										: "Simple draft (clips in order)"}{" "}
								· {draft.plan.shots.length} shots
								{draft.plan.repairs.length > 0 &&
									` · ${draft.plan.repairs.length} small fixes`}
							</p>
						</div>
					</div>
					{draft.appliedAt ? (
						<p className="text-sm" data-testid="draft-applied">
							On your timeline with captions and a title card. Open the editor
							to watch it and make changes.
						</p>
					) : (
						<Button
							variant="outline"
							disabled={applying || disabled}
							onClick={() => void layOut()}
						>
							{applying && <Loader2 className="size-4 animate-spin" />}
							Put this draft on the timeline
						</Button>
					)}
					{stale && (
						<p className="text-sm text-amber-600 dark:text-amber-400">
							Your clips or voiceover changed since this draft. Rebuild it to
							include them.
						</p>
					)}
					{draft.plan.origin === "fallback" &&
						draft.plan.rejectedBecause.length > 0 && (
							<p className="text-muted-foreground text-xs">
								Why: {draft.plan.rejectedBecause[0]}
							</p>
						)}
					{draft.notes && draft.notes.length > 0 && (
						<p className="text-sm" data-testid="draft-matches">
							{matchSummary(draft.notes)}
						</p>
					)}
					{tip && (
						<p
							className="text-muted-foreground text-xs"
							data-testid="footage-tip"
						>
							{tip}
						</p>
					)}
					{draft.notices.length > 0 && (
						<p className="text-muted-foreground text-xs">
							Not described: {draft.notices.join("; ")}
						</p>
					)}
					<details className="text-sm">
						<summary className="text-muted-foreground cursor-pointer text-xs">
							See the {draft.plan.shots.length} shots
						</summary>
						<ol className="mt-2 flex flex-col gap-2" aria-label="Shots">
							{storyboard(draft.plan.shots).map((row) => (
								<li key={row.startSec} className="text-sm">
									<span className="text-muted-foreground tabular-nums">
										{clock(row.startSec)}-{clock(row.endSec)}
									</span>{" "}
									{row.kind === "match" ? (
										<>
											<span className="font-medium">
												{clipNames.get(row.clipId) ?? "missing clip"}
											</span>
											<span className="text-muted-foreground text-xs">
												{" "}
												fits what you say
											</span>
										</>
									) : (
										<>
											<span className="font-medium">
												{row.clipIds
													.map((id) => clipNames.get(id) ?? "missing clip")
													.join(", ")}
											</span>
											<span className="text-muted-foreground text-xs">
												{" "}
												flowing, with soft fades
											</span>
										</>
									)}
								</li>
							))}
						</ol>
					</details>
				</div>
			)}

			{day?.aiUsage && day.aiUsage.length > 0 && (
				<CostPanel usage={day.aiUsage} />
			)}
		</div>
	);
}

const STEP_LABELS: Record<AiStep, string> = {
	"clip-analysis": "Clip analysis",
	"edit-planning": "Edit planning",
};

/** Dev panel: estimated AI cost for this video, from logged token usage. */
function CostPanel({ usage }: { usage: NonNullable<DayRecord["aiUsage"]> }) {
	const total = summarizeUsage(usage);
	const steps = (Object.keys(STEP_LABELS) as AiStep[])
		.map((step) => ({
			step,
			summary: summarizeUsage(usage.filter((call) => call.step === step)),
		}))
		.filter(({ summary }) => summary.calls > 0);
	const fellBack = usage.filter((call) => call.servedBy !== call.model).length;
	return (
		<details className="text-muted-foreground text-xs" data-testid="ai-cost">
			<summary className="cursor-pointer select-none">
				Estimated AI cost for this video: ${total.costUsd.toFixed(3)} (
				{total.calls} calls)
			</summary>
			<table className="mt-2 w-full tabular-nums">
				<thead>
					<tr className="text-left">
						<th className="font-medium">Step</th>
						<th className="text-right font-medium">Calls</th>
						<th className="text-right font-medium">In</th>
						<th className="text-right font-medium">Cached</th>
						<th className="text-right font-medium">Out</th>
						<th className="text-right font-medium">Time</th>
						<th className="text-right font-medium">Cost</th>
					</tr>
				</thead>
				<tbody>
					{steps.map(({ step, summary }) => (
						<tr key={step}>
							<td>{STEP_LABELS[step]}</td>
							<td className="text-right">{summary.calls}</td>
							<td className="text-right">
								{summary.inputTokens.toLocaleString()}
							</td>
							<td className="text-right">
								{summary.cacheReadTokens.toLocaleString()}
							</td>
							<td className="text-right">
								{summary.outputTokens.toLocaleString()}
							</td>
							<td className="text-right">{(summary.ms / 1000).toFixed(1)} s</td>
							<td className="text-right">${summary.costUsd.toFixed(3)}</td>
						</tr>
					))}
				</tbody>
			</table>
			<p className="mt-1">
				Prices for {usage[0]?.model}; includes rebuilds.
				{fellBack > 0 &&
					` ${fellBack} call(s) were answered by a fallback model.`}
			</p>
		</details>
	);
}
