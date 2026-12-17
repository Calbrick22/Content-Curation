"use client";

import { Download, Loader2, Share } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/utils/ui";
import { canShareFile, shareOrDownload } from "../day-export";
import { buildTuningFile } from "../tuning-export";
import type { DayRecord } from "../types";

type Stage =
	| { kind: "idle" }
	| { kind: "working"; done: number; total: number }
	| { kind: "done"; file: File }
	| { kind: "error"; message: string };

const RATINGS = [1, 2, 3, 4, 5];

/**
 * Saves the day for tuning the auto-edit: a rating, a note, and a small file
 * of what the draft had to work with. The file goes wherever the person
 * shares it; nothing is uploaded.
 */
export function TuningPanel({
	day,
	disabled,
}: {
	day: DayRecord;
	disabled?: boolean;
}) {
	const [rating, setRating] = useState<number | null>(null);
	const [note, setNote] = useState("");
	const [stage, setStage] = useState<Stage>({ kind: "idle" });
	const working = stage.kind === "working";

	const build = async () => {
		setStage({ kind: "working", done: 0, total: 0 });
		try {
			const { file } = await buildTuningFile({
				day,
				rating,
				note,
				onProgress: (done, total) => setStage({ kind: "working", done, total }),
			});
			setStage({ kind: "done", file });
		} catch (error) {
			setStage({
				kind: "error",
				message:
					error instanceof Error ? error.message : "Couldn't make the file.",
			});
		}
	};

	return (
		<details className="rounded-xl border p-3" data-testid="tuning-panel">
			<summary className="cursor-pointer text-sm font-medium">
				Help tune the auto-edit
			</summary>
			<div className="mt-3 flex flex-col gap-3">
				<p className="text-muted-foreground text-sm">
					Saves a small file with this day's transcript, small still frames from
					each clip, and how the draft was cut. Not the videos or your voice.
					Send it over to tune the auto-edit on real days.
				</p>

				<fieldset className="flex flex-col gap-1.5">
					<legend className="mb-1.5 text-sm">How good was the draft?</legend>
					<div className="flex gap-2">
						{RATINGS.map((value) => (
							<button
								key={value}
								type="button"
								aria-pressed={rating === value}
								aria-label={`${value} out of 5`}
								disabled={working}
								onClick={() => setRating(rating === value ? null : value)}
								className={cn(
									"h-10 flex-1 rounded-lg border text-sm",
									rating === value && "bg-foreground text-background",
								)}
							>
								{value}
							</button>
						))}
					</div>
					<span className="text-muted-foreground text-xs">
						1: unusable, 5: would post as it was.
					</span>
				</fieldset>

				<label className="flex flex-col gap-1.5 text-sm">
					What felt off? (optional)
					<textarea
						value={note}
						disabled={working}
						onChange={(event) => setNote(event.target.value)}
						rows={2}
						maxLength={1000}
						className="bg-background rounded-lg border p-2 text-sm"
						placeholder="e.g. the cut at 0:12 jumps, too much of the coffee clip"
					/>
				</label>

				{(stage.kind === "idle" || stage.kind === "error") && (
					<Button
						variant="outline"
						disabled={disabled}
						onClick={() => void build()}
					>
						Make the tuning file
					</Button>
				)}

				{working && (
					<p
						className="text-muted-foreground flex items-center gap-2 text-sm"
						aria-live="polite"
						data-testid="tuning-progress"
					>
						<Loader2 className="size-4 animate-spin" />
						{stage.total
							? `Reading clip ${Math.min(stage.done + 1, stage.total)} of ${stage.total}…`
							: "Starting…"}
					</p>
				)}

				{stage.kind === "done" && (
					<div className="flex flex-col gap-2" data-testid="tuning-done">
						<p className="text-sm">
							Ready: {(stage.file.size / 1e6).toFixed(1)} MB.
						</p>
						<Button
							className="gap-2"
							onClick={() => void shareOrDownload(stage.file)}
						>
							{canShareFile(stage.file) ? (
								<>
									<Share className="size-4" />
									Share the tuning file…
								</>
							) : (
								<>
									<Download className="size-4" />
									Save the tuning file
								</>
							)}
						</Button>
						<Button variant="ghost" onClick={() => void build()}>
							Make it again
						</Button>
					</div>
				)}

				{stage.kind === "error" && (
					<p role="alert" className="text-destructive text-sm">
						{stage.message}
					</p>
				)}
			</div>
		</details>
	);
}
