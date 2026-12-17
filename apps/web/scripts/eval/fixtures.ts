import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { round3 } from "@/ai/cuts";
import type { ClipDescription, TimedTranscript, TimedWord } from "@/ai/schemas";

/*
 * The synthetic days in fixtures/days/. Each day.json is hand-written: the
 * clips (drawn by ffmpeg as coloured cards with on-screen text, so what each
 * shows is checkable), the voiceover sentences and, for each sentence, the
 * clips that would be an acceptable match.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES_DIR = path.resolve(here, "../../../../fixtures/days");

export interface FixtureScene {
	seconds: number;
	bg: string;
	title: string;
	lines: string[];
	/** Key in photos.json: the real photo used for this scene's photo clip. */
	photo?: string;
}

/**
 * Two versions of every clip. "cards" draw the scene's label as text, which
 * suits Claude's analysis but flatters image-text matching (it can read).
 * "photos" pan across a real photo of the scene, with no label.
 */
export type Footage = "cards" | "photos";

export interface FixtureClip {
	id: string;
	scenes: FixtureScene[];
	tags: string[];
}

export interface FixtureSentence {
	text: string;
	/** Clip IDs that would be a good match for this sentence. */
	acceptable: string[];
}

export interface FixtureDay {
	id: string;
	topic: string;
	edgeCases: string[];
	voiceover: {
		leadInSec: number;
		tailSec: number;
		sentences: FixtureSentence[];
	};
	clips: FixtureClip[];
}

export function loadDays(only?: string[]): FixtureDay[] {
	return readdirSync(FIXTURES_DIR)
		.filter((name) => existsSync(path.join(FIXTURES_DIR, name, "day.json")))
		.filter(
			(name) => !only?.length || only.some((prefix) => name.startsWith(prefix)),
		)
		.sort()
		.map((name) =>
			JSON.parse(
				readFileSync(path.join(FIXTURES_DIR, name, "day.json"), "utf8"),
			),
		);
}

export function dayDir(day: FixtureDay): string {
	return path.join(FIXTURES_DIR, day.id);
}

export function clipPath(
	day: FixtureDay,
	clipId: string,
	footage: Footage = "cards",
): string {
	const folder = footage === "cards" ? "clips" : "clips-photos";
	return path.join(dayDir(day), folder, `${clipId}.mp4`);
}

export function clipDurationSec(clip: FixtureClip): number {
	return round3(clip.scenes.reduce((sum, scene) => sum + scene.seconds, 0));
}

/**
 * Word timings for the scripted voiceover, at a natural pace: longer words
 * take longer, with short gaps between words and longer pauses after commas
 * and sentences. `sentenceSpans` gives each sentence's start and end.
 */
export function scriptedTranscript(day: FixtureDay): {
	transcript: TimedTranscript;
	sentenceSpans: Array<{ start: number; end: number }>;
} {
	const words: TimedWord[] = [];
	const sentenceSpans: Array<{ start: number; end: number }> = [];
	let t = day.voiceover.leadInSec;
	for (const sentence of day.voiceover.sentences) {
		const start = t;
		const tokens = sentence.text.split(/\s+/).filter(Boolean);
		tokens.forEach((token, index) => {
			const letters = token.replace(/[^A-Za-z0-9]/g, "").length;
			const duration = Math.min(0.9, 0.14 + 0.055 * letters);
			words.push({ text: token, start: round3(t), end: round3(t + duration) });
			t += duration;
			const last = index === tokens.length - 1;
			t += last ? 0.55 : /[,:;]$/.test(token) ? 0.28 : 0.07;
		});
		sentenceSpans.push({
			start: round3(start),
			end: words[words.length - 1].end,
		});
	}
	const lastEnd = words.length
		? words[words.length - 1].end
		: day.voiceover.leadInSec;
	return {
		transcript: { durationSec: round3(lastEnd + day.voiceover.tailSec), words },
		sentenceSpans,
	};
}

/**
 * A hand-written catalog from the clip specs: what a perfect clip analyst
 * would say. Lets the planner be evaluated on its own.
 */
export function labelCatalog(day: FixtureDay): ClipDescription[] {
	return day.clips.map((clip) => {
		let t = 0;
		const segments = clip.scenes.map((scene) => {
			const segment = {
				startSec: round3(t),
				endSec: round3(t + scene.seconds),
				description: `${scene.title.toLowerCase()}: ${scene.lines.join(", ")}`,
				usability: "good" as const,
				flags: {
					faceVisible: false,
					shaky: false,
					dark: false,
					blurry: false,
					static: false,
				},
			};
			t += scene.seconds;
			return segment;
		});
		return {
			clipId: clip.id,
			durationSec: clipDurationSec(clip),
			promptVersion: "labels",
			summary: clip.scenes
				.map(
					(scene) => `${scene.title.toLowerCase()} (${scene.lines.join(", ")})`,
				)
				.join(", then "),
			setting: clip.scenes[0].title.toLowerCase(),
			activity: clip.scenes.map((scene) => scene.lines[0]).join("; "),
			visibleText: clip.scenes.flatMap((scene) => [
				scene.title,
				...scene.lines,
			]),
			tags: clip.tags,
			mood: null,
			segments,
			confidence: "high",
		};
	});
}
