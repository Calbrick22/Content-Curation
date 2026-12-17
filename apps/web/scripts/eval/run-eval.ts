/**
 * Eval harness for the draft: runs a planner over the fixture days and
 * scores each plan.
 *
 *   bun run eval                                 # fallback planner, hand-written catalog
 *   bun run eval -- --planner oracle             # checks the harness itself (should score 100%)
 *   bun run eval -- --planner claude --confirm   # Claude plans from the hand-written catalog
 *   bun run eval -- --planner claude --catalog claude --confirm   # the full pipeline
 *
 * Options: --days 01,03 (prefixes), --runs N, --verbose (per-sentence table).
 * Anything with "claude" calls the Claude API and spends money, so it needs
 * --confirm; it prints an estimate first. Generate the clips with
 * `bun run fixtures` before using --catalog claude.
 *
 * Metrics (BUILD_PROMPT.md, evals): coverage validity (must be 100%), match
 * accuracy (sentences whose on-screen clip is acceptable; target 80%),
 * pacing (shots 1.2-4 s) and variety (no footage reused while unused
 * footage remained).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AI_MODEL } from "@/ai/config";
import { summarizeUsage } from "@/ai/cost";
import { round3 } from "@/ai/cuts";
import { frameTimes, scaledSize } from "@/ai/frames";
import { fallbackOnlyPlan } from "@/ai/planner";
import { repairEditPlan } from "@/ai/repair";
import {
	CLIP_ANALYST_VERSION,
	EDIT_DIRECTOR_VERSION,
} from "@/ai/prompts/versions";
import type {
	AiUsage,
	ClipDescription,
	EditPlan,
	Shot,
	TimedTranscript,
} from "@/ai/schemas";
import { analyzeClip, planEditWithClaude } from "@/app/api/ai/_lib/steps";
import {
	clipDurationSec,
	clipPath,
	dayDir,
	FIXTURES_DIR,
	type FixtureDay,
	labelCatalog,
	loadDays,
	scriptedTranscript,
} from "./fixtures";
import { type DayScores, scorePlan } from "./metrics";

const args = process.argv.slice(2);
function option(name: string, fallback: string): string {
	const index = args.indexOf(`--${name}`);
	return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}
const planner = option("planner", "fallback") as
	| "fallback"
	| "oracle"
	| "claude";
const catalogSource = option("catalog", "labels") as "labels" | "claude";
const runs = Number(option("runs", "1"));
const onlyDays = option("days", "").split(",").filter(Boolean);
const confirmed = args.includes("--confirm");
const verbose = args.includes("--verbose");

if (
	!["fallback", "oracle", "claude"].includes(planner) ||
	!["labels", "claude"].includes(catalogSource)
) {
	console.error("--planner fallback|oracle|claude, --catalog labels|claude");
	process.exit(2);
}

const days = loadDays(onlyDays);
const usage: AiUsage[] = [];

// ---------------------------------------------------------------- catalogs

function claudeCatalogPath(day: FixtureDay) {
	return path.join(dayDir(day), `catalog.claude.${CLIP_ANALYST_VERSION}.json`);
}

function readClaudeCatalog(day: FixtureDay): Record<string, ClipDescription> {
	const file = claudeCatalogPath(day);
	return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
}

/** Frames as the browser would take them, using ffmpeg. */
function sampleFramesWithFfmpeg(file: string, durationSec: number) {
	return frameTimes(durationSec).map((timeSec) => {
		const size = scaledSize(540, 960);
		const jpeg = execFileSync("ffmpeg", [
			"-v",
			"error",
			"-ss",
			String(timeSec),
			"-i",
			file,
			"-frames:v",
			"1",
			"-vf",
			`scale=${size.width}:${size.height}`,
			"-q:v",
			"4",
			"-f",
			"image2",
			"-c:v",
			"mjpeg",
			"-",
		]);
		return { timeSec, jpegBase64: jpeg.toString("base64") };
	});
}

async function catalogFor(day: FixtureDay): Promise<ClipDescription[]> {
	if (catalogSource === "labels") return labelCatalog(day);
	const cached = readClaudeCatalog(day);
	for (const clip of day.clips) {
		if (cached[clip.id]) continue;
		const file = clipPath(day, clip.id);
		if (!existsSync(file))
			throw new Error(`Missing ${file}. Run \`bun run fixtures\` first.`);
		const durationSec = clipDurationSec(clip);
		const result = await analyzeClip({
			clipId: clip.id,
			durationSec,
			frames: sampleFramesWithFfmpeg(file, durationSec),
		});
		if (!result.ok) throw new Error(`${day.id}/${clip.id}: ${result.reason}`);
		usage.push(result.usage);
		cached[clip.id] = result.description;
		writeFileSync(
			claudeCatalogPath(day),
			`${JSON.stringify(cached, null, 1)}\n`,
		);
		process.stderr.write(
			`  described ${day.id}/${clip.id}: ${result.description.summary}\n`,
		);
	}
	return day.clips.map((clip) => cached[clip.id]);
}

// ---------------------------------------------------------------- planners

/** A plan straight from the labels: the first acceptable clip per sentence. */
function oraclePlan(
	day: FixtureDay,
	transcript: TimedTranscript,
	spans: Array<{ start: number; end: number }>,
): EditPlan {
	const durations = new Map(
		day.clips.map((clip) => [clip.id, clipDurationSec(clip)]),
	);
	const cursor = new Map<string, number>();
	const shots: Shot[] = [];
	const bounds = spans.map((span, i) =>
		i === 0 ? 0 : (spans[i - 1].end + span.start) / 2,
	);
	bounds.push(transcript.durationSec);
	day.voiceover.sentences.forEach((sentence, i) => {
		const clipId = sentence.acceptable[0];
		const clipLength = durations.get(clipId) ?? 0;
		let t = bounds[i];
		while (bounds[i + 1] - t > 0.001) {
			const length = Math.min(bounds[i + 1] - t, clipLength);
			let at = cursor.get(clipId) ?? 0;
			if (at + length > clipLength + 0.001) at = 0;
			shots.push({
				vStartSec: round3(t),
				vEndSec: round3(t + length),
				clipId,
				sourceInSec: round3(at),
				sourceOutSec: round3(at + length),
				matchType: "literal",
				reason: "oracle",
			});
			cursor.set(clipId, at + length);
			t += length;
		}
	});
	return {
		title: "Oracle",
		shots,
		overlays: [],
		promptVersion: "oracle",
		origin: "model",
		attempts: 0,
		repairs: [],
		rejectedBecause: [],
	};
}

async function planFor(
	day: FixtureDay,
	transcript: TimedTranscript,
	catalog: ClipDescription[],
	spans: Array<{ start: number; end: number }>,
): Promise<EditPlan> {
	if (planner === "oracle") {
		// Through the same repair step as a model plan, so it is valid too.
		const raw = oraclePlan(day, transcript, spans);
		const repaired = repairEditPlan(raw, { transcript, catalog });
		return {
			...raw,
			...repaired.plan,
			repairs: repaired.repairs,
			rejectedBecause: repaired.major,
		};
	}
	if (planner === "fallback")
		return fallbackOnlyPlan({ transcript, catalog }, "eval: fallback planner");
	const result = await planEditWithClaude({ transcript, catalog });
	usage.push(...result.usage);
	return result.plan;
}

// ---------------------------------------------------------------- run

const pct = (n: number, d: number) =>
	d === 0 ? "n/a" : `${Math.round((100 * n) / d)}%`;
const pad = (s: string | number, n: number) => String(s).padEnd(n);

async function main() {
	const usesClaude = planner === "claude" || catalogSource === "claude";
	if (usesClaude) {
		const clipsToDescribe =
			catalogSource === "claude"
				? days.reduce(
						(n, day) =>
							n + day.clips.filter((c) => !readClaudeCatalog(day)[c.id]).length,
						0,
					)
				: 0;
		const planCalls = planner === "claude" ? days.length * runs : 0;
		// Rough: ~$0.03 per clip at low effort, ~$0.30 per plan at high effort.
		const estimate = clipsToDescribe * 0.03 + planCalls * 0.3;
		console.log(
			`This calls ${AI_MODEL}: ${clipsToDescribe} clip analyses and ${planCalls}-${planCalls * 2} planning calls, roughly $${estimate.toFixed(2)}-$${(estimate + planCalls * 0.3).toFixed(2)}.`,
		);
		if (process.env.ANTHROPIC_BASE_URL) {
			console.log(
				`Note: ANTHROPIC_BASE_URL is set, so requests go to ${process.env.ANTHROPIC_BASE_URL}.`,
			);
		}
		if (!confirmed) {
			console.log("Add --confirm to run it.");
			process.exit(1);
		}
	}

	const rows: Array<{
		day: FixtureDay;
		run: number;
		plan: EditPlan;
		scores: DayScores;
		ms: number;
	}> = [];
	for (const day of days) {
		const { transcript, sentenceSpans } = scriptedTranscript(day);
		const catalog = await catalogFor(day);
		for (let run = 1; run <= runs; run++) {
			const started = performance.now();
			const plan = await planFor(day, transcript, catalog, sentenceSpans);
			const ms = performance.now() - started;
			const scores = scorePlan({
				plan,
				transcript,
				catalog,
				sentences: day.voiceover.sentences,
				sentenceSpans,
			});
			rows.push({ day, run, plan, scores, ms });
		}
	}

	console.log(
		`\nplanner: ${planner}${planner === "claude" ? ` (${EDIT_DIRECTOR_VERSION})` : ""}   catalog: ${catalogSource}${catalogSource === "claude" ? ` (${CLIP_ANALYST_VERSION})` : ""}   model: ${usesClaude ? AI_MODEL : "none"}\n`,
	);
	console.log(
		`${pad("day", 24)}${pad("valid", 7)}${pad("match", 12)}${pad("pacing", 12)}${pad("variety", 12)}${pad("shots", 7)}${pad("mean", 7)}${pad("origin", 10)}${pad("tries", 6)}fixes`,
	);
	for (const { day, run, plan, scores } of rows) {
		const name = runs > 1 ? `${day.id} #${run}` : day.id;
		const variety = scores.shots - scores.prematureReuse;
		console.log(
			`${pad(name, 24)}${pad(scores.valid ? "yes" : "NO", 7)}${pad(`${scores.matched}/${scores.sentences.length} ${pct(scores.matched, scores.sentences.length)}`, 12)}${pad(`${scores.paced}/${scores.shots} ${pct(scores.paced, scores.shots)}`, 12)}${pad(`${variety}/${scores.shots} ${pct(variety, scores.shots)}`, 12)}${pad(scores.shots, 7)}${pad(`${scores.meanShotSec.toFixed(1)}s`, 7)}${pad(plan.origin, 10)}${pad(plan.attempts, 6)}${plan.repairs.length}`,
		);
		if (!scores.valid) console.log(`    errors: ${scores.errors.join(" | ")}`);
		if (plan.rejectedBecause.length && planner === "claude")
			console.log(
				`    retry/fallback because: ${plan.rejectedBecause.slice(0, 3).join(" | ")}`,
			);
		if (verbose || planner === "claude") {
			for (const s of scores.sentences.filter((x) => verbose || !x.ok)) {
				console.log(
					`    ${s.ok ? "ok  " : "MISS"} ${pad(s.shown ?? "-", 18)} want ${s.acceptable.join("/")}: ${s.text}`,
				);
			}
		}
	}

	const total = rows.reduce(
		(sum, { scores }) => ({
			valid: sum.valid + (scores.valid ? 1 : 0),
			matched: sum.matched + scores.matched,
			sentences: sum.sentences + scores.sentences.length,
			paced: sum.paced + scores.paced,
			shots: sum.shots + scores.shots,
			premature: sum.premature + scores.prematureReuse,
			face: sum.face + scores.faceSeconds,
		}),
		{
			valid: 0,
			matched: 0,
			sentences: 0,
			paced: 0,
			shots: 0,
			premature: 0,
			face: 0,
		},
	);
	console.log(
		`\nOVERALL  coverage validity ${pct(total.valid, rows.length)} (${total.valid}/${rows.length})   match accuracy ${pct(total.matched, total.sentences)} (${total.matched}/${total.sentences})   pacing ${pct(total.paced, total.shots)}   variety ${pct(total.shots - total.premature, total.shots)}   face ${total.face.toFixed(1)} s`,
	);
	const cost = summarizeUsage(usage);
	if (cost.calls > 0) {
		const planning = summarizeUsage(
			usage.filter((u) => u.step === "edit-planning"),
		);
		const analysis = summarizeUsage(
			usage.filter((u) => u.step === "clip-analysis"),
		);
		console.log(
			`COST     ${cost.calls} calls, est. $${cost.costUsd.toFixed(3)} (clip analysis ${analysis.calls} calls $${analysis.costUsd.toFixed(3)}, ${(analysis.ms / Math.max(1, analysis.calls) / 1000).toFixed(1)} s each; planning ${planning.calls} calls $${planning.costUsd.toFixed(3)}, ${(planning.ms / Math.max(1, planning.calls) / 1000).toFixed(1)} s each); cache reads ${cost.cacheReadTokens} tokens`,
		);
	}

	const resultsDir = path.join(FIXTURES_DIR, "results");
	mkdirSync(resultsDir, { recursive: true });
	const report = {
		at: new Date().toISOString(),
		planner,
		catalog: catalogSource,
		model: usesClaude ? AI_MODEL : null,
		prompts: {
			clipAnalyst: CLIP_ANALYST_VERSION,
			editDirector: EDIT_DIRECTOR_VERSION,
		},
		overall: { ...total, days: rows.length },
		usage: cost,
		days: rows.map(({ day, run, plan, scores, ms }) => ({
			day: day.id,
			run,
			ms: Math.round(ms),
			scores,
			plan,
		})),
	};
	const file = path.join(resultsDir, `${planner}-${catalogSource}.json`);
	writeFileSync(file, `${JSON.stringify(report, null, 1)}\n`);
	console.log(`\nSaved ${path.relative(process.cwd(), file)}`);
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
