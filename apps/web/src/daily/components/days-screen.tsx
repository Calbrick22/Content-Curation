"use client";

import { ArrowLeft, Download, Loader2, Share } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { canShareFile, getDayExport, shareOrDownload } from "../day-export";
import { listActiveDays } from "../day-session";
import { toLocalDateKey } from "../day-store";
import { currentStreak, dayCounts, longestStreak } from "../history";
import type { DayRecord } from "../types";

function dateLabel(dateKey: string): string {
	const [year, month, day] = dateKey.split("-").map(Number);
	return new Intl.DateTimeFormat("en-GB", {
		weekday: "short",
		day: "numeric",
		month: "short",
		year: "numeric",
	}).format(new Date(year, month - 1, day));
}

/** Every day so far, newest first, with the streak at the top. */
export function DaysScreen() {
	const [days, setDays] = useState<DayRecord[] | null>(null);

	useEffect(() => {
		listActiveDays()
			.then((list) => setDays([...list].reverse()))
			.catch(() => setDays([]));
	}, []);

	if (!days) {
		return (
			<div className="flex min-h-dvh items-center justify-center">
				<Loader2
					className="text-muted-foreground size-6 animate-spin"
					aria-label="Loading"
				/>
			</div>
		);
	}

	const streak = currentStreak({ days, today: toLocalDateKey() });
	const best = longestStreak(days);
	const recorded = days.filter(dayCounts).length;

	return (
		<div className="bg-background min-h-dvh">
			<div className="mx-auto flex max-w-md flex-col gap-5 px-4 pt-5 pb-16">
				<header className="flex items-center gap-2">
					<Button
						asChild
						variant="ghost"
						size="icon"
						aria-label="Back to today"
					>
						<Link href="/today">
							<ArrowLeft className="size-5" />
						</Link>
					</Button>
					<h1 className="text-xl font-bold">History</h1>
				</header>

				<dl className="grid grid-cols-3 gap-2 text-center" data-testid="stats">
					<Stat
						label="Current streak"
						value={`${streak} ${streak === 1 ? "day" : "days"}`}
					/>
					<Stat
						label="Best streak"
						value={`${best} ${best === 1 ? "day" : "days"}`}
					/>
					<Stat label="Days recorded" value={String(recorded)} />
				</dl>

				{days.length === 0 ? (
					<p className="text-muted-foreground text-sm">
						Nothing yet. Your first day starts on the{" "}
						<Link href="/today" className="underline">
							Today
						</Link>{" "}
						screen.
					</p>
				) : (
					<ol className="flex flex-col gap-3" aria-label="Days">
						{days.map((day) => (
							<DayCard key={day.projectId} day={day} />
						))}
					</ol>
				)}
			</div>
		</div>
	);
}

function Stat({ label, value }: { label: string; value: string }) {
	return (
		<div className="rounded-xl border p-3">
			<dd className="text-lg font-semibold">{value}</dd>
			<dt className="text-muted-foreground text-xs">{label}</dt>
		</div>
	);
}

function DayCard({ day }: { day: DayRecord }) {
	const [sharing, setSharing] = useState(false);
	const transcript = day.transcript?.text ?? "";
	const status = day.exportedAt
		? "Video made"
		: day.draft?.appliedAt
			? "Draft ready"
			: day.voiceover
				? "Voiceover recorded"
				: "Clips only";

	const share = async () => {
		setSharing(true);
		try {
			const saved = await getDayExport(day.projectId);
			if (!saved) {
				toast.error(
					"That video isn't on this device any more. Export it again.",
				);
				return;
			}
			await shareOrDownload(
				new File([saved.blob], saved.fileName, { type: "video/mp4" }),
			);
		} finally {
			setSharing(false);
		}
	};

	return (
		<li className="flex flex-col gap-2 rounded-xl border p-3">
			<div className="flex items-baseline justify-between gap-2">
				<p className="font-semibold">Day {day.dayNumber}</p>
				<p className="text-muted-foreground text-xs">{dateLabel(day.date)}</p>
			</div>
			<p className="text-muted-foreground text-xs">
				{status}
				{day.draft?.plan.title ? ` · ${day.draft.plan.title}` : ""}
			</p>
			{transcript && (
				<details className="text-sm">
					<summary className="line-clamp-2 cursor-pointer">
						{transcript}
					</summary>
					<p className="text-muted-foreground mt-1">{transcript}</p>
				</details>
			)}
			<div className="flex gap-2">
				<Button asChild variant="outline" size="sm" className="h-10 flex-1">
					<Link href={`/editor/${day.projectId}`}>Open</Link>
				</Button>
				{day.exportedAt && (
					<Button
						size="sm"
						className="h-10 flex-1 gap-1.5"
						disabled={sharing}
						onClick={() => void share()}
					>
						{sharing ? (
							<Loader2 className="size-4 animate-spin" />
						) : typeof navigator !== "undefined" &&
							canShareFile(new File([], "x.mp4", { type: "video/mp4" })) ? (
							<Share className="size-4" />
						) : (
							<Download className="size-4" />
						)}
						Video
					</Button>
				)}
			</div>
		</li>
	);
}
