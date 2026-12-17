/**
 * Eval harness for the draft: runs a planner over the fixture days and
 * scores each plan.
 *
 *   bun run eval                                 # fallback planner, hand-written catalog
 *   bun run eval -- --planner oracle             # checks the harness itself (should score 100%)
 *   bun run eval -- --planner claude --confirm   # Claude plans from the hand-written catalog
 *   bun run eval -- --planner claude --catalog claude --confirm   # the full pipeline
 *   bun run eval -- --planner local              # on-device matching, real photos, free
 *   bun run eval -- --planner local --model siglip-b16 --footage cards
 *
 * Options: --days 01,03 (prefixes), --runs N, --verbose (per-sentence table).
 *
 *   bun run eval -- --planner local --real       # real days exported from the phone
 *
 * --real [dir] replays the planner on the tuning files in fixtures/real-days/
 * (or dir) and scores the whole video, next to the phone's own draft and the
 * cut the person ended up with. Real days have no labels, so there is no
 * match accuracy for them; --days filters by file name.
 * For --planner local: --model (a key of LOCAL_MATCH_MODELS), --footage
 * photos|cards (default photos; cards print each scene's label, which the
 * model can read, so they flatter it) and --template (what is embedded for
 * each sentence, "{}" is the sentence). Generate photo clips with
 * `bun run fixtures -- --footage photos`. Embeddings are cached in
 * fixtures/days/.cache/.
 * Anything with "claude" calls the Claude API and spends money, so it needs
 * --confirm; it prints an estimate first. Generate the clips with
 * `bun run fixtures` before using --catalog claude.
 *
 * Metrics (BUILD_PROMPT.md, evals): coverage validity (must be 100%), match
 * accuracy (sentences whose on-screen clip is acceptable; target 80%),
 * pacing (shots 1.2-4 s) and variety (no footage reused while unused
 * footage remained). Whole-video scores (scripts/eval/video-metrics.ts) come
 * from the footage analysis: quality of the footage on screen, stutters
 * (replays and jump cuts; 0 when there is enough footage: see the footage
 * column, footage over voiceover length) and scene changes inside shots.
 */
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	AI_MODEL,
	LOCAL_MATCH_MODEL,
	LOCAL_MATCH_MODELS,
	LOCAL_PLANNER,
	type LocalMatchModelKey,
} from "@/ai/config";
import { type Embedder, loadEmbedder, RawImage } from "@/ai/local/embedder";
import type { ClipEmbeddings } from "@/ai/local/matching";
import {
	planOnDevice,
	SENTENCE_TEMPLATE,
	sentenceTexts,
} from "@/ai/local/plan-on-device";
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
	type Footage,
	labelCatalog,
	loadDays,
	scriptedTranscript,
} from "./fixtures";
import { type DayScores, scorePlan } from "./metrics";
import {
	finalCut,
	fixtureFootage,
	loadRealDays,
	previewsToEmbed,
	REAL_DAYS_DIR,
	type RealDay,
	realCatalog,
	realFootage,
	realTranscript,
	storedEmbeddings,
	storedSentenceVectors,
	usableClips,
} from "./real-days";
import {
	type ClipFootage,
	type CutShot,
	cutFromPlan,
	draftAgreement,
	scoreVideo,
	type VideoScores,
} from "./video-metrics";

const args = process.argv.slice(2);
function option(name: string, fallback: string): string {
	const index = args.indexOf(`--${name}`);
	const value = args[index + 1];
	return index >= 0 && value && !value.startsWith("--") ? value : fallback;
}
const planner = option("planner", "fallback") as
	| "fallback"
	| "oracle"
	| "claude"
	| "local";
const catalogSource = option("catalog", "labels") as "labels" | "claude";
const runs = Number(option("runs", "1"));
const onlyDays = option("days", "").split(",").filter(Boolean);
const confirmed = args.includes("--confirm");
const verbose = args.includes("--verbose");
const footage = option(
	"footage",
	planner === "local" ? "photos" : "cards",
) as Footage;
const matchModel = option("model", LOCAL_MATCH_MODEL) as LocalMatchModelKey;
const template = option("template", SENTENCE_TEMPLATE);
const realDir = args.includes("--real") ? option("real", REAL_DAYS_DIR) : null;
// --set neighbourWeight=0,reusePenalty=0.4: try planner settings without editing config.
const overrides = Object.fromEntries(
	option("set", "")
		.split(",")
		.filter(Boolean)
		.map((pair) => pair.split("=") as [string, string]),
);
for (const [key, value] of Object.entries(overrides)) {
	if (!(key in LOCAL_PLANNER) || Number.isNaN(Number(value))) {
		console.error(`--set: unknown or non-numeric ${key}=${value}`);
		process.exit(2);
	}
	(LOCAL_PLANNER as unknown as Record<string, number>)[key] = Number(value);
}

if (
	!["fallback", "oracle", "claude", "local"].includes(planner) ||
	!["labels", "claude"].includes(catalogSource) ||
	!["cards", "photos"].includes(footage) ||
	!(matchModel in LOCAL_MATCH_MODELS)
) {
	console.error(
		`--planner fallback|oracle|claude|local, --catalog labels|claude, --footage cards|photos, --model ${Object.keys(LOCAL_MATCH_MODELS).join("|")}`,
	);
	process.exit(2);
}

const days = realDir ? [] : loadDays(onlyDays);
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

// ---------------------------------------------------------------- on-device

let embedder: Embedder | null = null;
const timing = { loadMs: 0, frames: 0, frameMs: 0, sentences: 0, textMs: 0 };

async function getEmbedder(): Promise<Embedder> {
	if (!embedder) {
		const started = performance.now();
		embedder = await loadEmbedder(matchModel, { device: "cpu" });
		timing.loadMs = performance.now() - started;
	}
	return embedder;
}

function embeddingCachePath(day: FixtureDay) {
	return path.join(
		FIXTURES_DIR,
		".cache",
		"embeddings",
		footage,
		matchModel,
		`${day.id}.json`,
	);
}

/** Frame embeddings for each clip, as the phone would make them. */
async function clipEmbeddingsFor(day: FixtureDay): Promise<ClipEmbeddings[]> {
	const cacheFile = embeddingCachePath(day);
	if (existsSync(cacheFile)) return JSON.parse(readFileSync(cacheFile, "utf8"));
	const model = await getEmbedder();
	const work = mkdtempSync(path.join(tmpdir(), "daily-cut-frames-"));
	try {
		const out: ClipEmbeddings[] = [];
		for (const clip of day.clips) {
			const file = clipPath(day, clip.id, footage);
			if (!existsSync(file))
				throw new Error(
					`Missing ${file}. Run \`bun run fixtures -- --footage ${footage}\` first.`,
				);
			const durationSec = clipDurationSec(clip);
			const frames = sampleFramesWithFfmpeg(file, durationSec);
			const images = await Promise.all(
				frames.map((frame, index) => {
					const jpeg = path.join(work, `${clip.id}-${index}.jpg`);
					writeFileSync(jpeg, Buffer.from(frame.jpegBase64, "base64"));
					return RawImage.read(jpeg);
				}),
			);
			const started = performance.now();
			const vectors = await model.embedImages(images);
			timing.frameMs += performance.now() - started;
			timing.frames += images.length;
			out.push({
				clipId: clip.id,
				durationSec,
				frames: frames.map((frame, index) => ({
					timeSec: frame.timeSec,
					vector: vectors[index],
				})),
			});
		}
		mkdirSync(path.dirname(cacheFile), { recursive: true });
		writeFileSync(cacheFile, JSON.stringify(out));
		return out;
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

/** What the phone knows about a clip without any AI: its length. */
function blankCatalog(day: FixtureDay): ClipDescription[] {
	return labelCatalog(day).map((clip) => ({
		...clip,
		summary: "",
		setting: "unknown",
		activity: "unknown",
		tags: [],
		promptVersion: "none",
		segments: [
			{
				...clip.segments[0],
				startSec: 0,
				endSec: clip.durationSec,
				description: "Not described.",
			},
		],
	}));
}

async function localPlan(
	day: FixtureDay,
	transcript: TimedTranscript,
): Promise<EditPlan> {
	const clips = await clipEmbeddingsFor(day);
	const context = { transcript, catalog: blankCatalog(day) };
	const model = await getEmbedder();
	const texts = sentenceTexts(context, template);
	const started = performance.now();
	const sentenceVectors = await model.embedTexts(texts);
	timing.textMs += performance.now() - started;
	timing.sentences += texts.length;
	return planOnDevice({ context, model: matchModel, clips, sentenceVectors })
		.plan;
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
	if (planner === "local") return localPlan(day, transcript);
	const result = await planEditWithClaude({ transcript, catalog });
	usage.push(...result.usage);
	return result.plan;
}

// ---------------------------------------------------------------- footage

/** Footage analysis of a made-up day's clips, or null if they aren't generated. */
async function footageFor(day: FixtureDay): Promise<ClipFootage[] | null> {
	const file = (clipId: string) => clipPath(day, clipId, footage);
	if (!day.clips.every((clip) => existsSync(file(clip.id)))) return null;
	return fixtureFootage(day, footage, file);
}

// ---------------------------------------------------------------- real days

function realEmbeddingCachePath(day: RealDay) {
	return path.join(
		path.dirname(REAL_DAYS_DIR),
		"real-days",
		".cache",
		matchModel,
		`${day.id}.json`,
	);
}

/** Frame vectors for a real day: the phone's own, or made from its previews. */
async function realClipEmbeddings(
	day: RealDay,
): Promise<{ clips: ClipEmbeddings[]; source: string }> {
	const stored = storedEmbeddings(day, matchModel);
	if (stored) return { clips: stored, source: "phone" };
	const cacheFile = realEmbeddingCachePath(day);
	if (existsSync(cacheFile))
		return {
			clips: JSON.parse(readFileSync(cacheFile, "utf8")),
			source: "previews",
		};
	const model = await getEmbedder();
	const work = mkdtempSync(path.join(tmpdir(), "daily-cut-real-"));
	try {
		const out: ClipEmbeddings[] = [];
		for (const clip of usableClips(day)) {
			const frames = previewsToEmbed(clip);
			if (frames.length === 0) continue;
			const images = await Promise.all(
				frames.map((frame, index) => {
					const jpeg = path.join(work, `${clip.id}-${index}.jpg`);
					writeFileSync(jpeg, frame.jpeg);
					return RawImage.read(jpeg);
				}),
			);
			const vectors = await model.embedImages(images);
			out.push({
				clipId: clip.id,
				durationSec: clip.plannedSec,
				frames: frames.map((frame, index) => ({
					timeSec: frame.timeSec,
					vector: vectors[index],
				})),
			});
		}
		mkdirSync(path.dirname(cacheFile), { recursive: true });
		writeFileSync(cacheFile, JSON.stringify(out));
		return { clips: out, source: "previews" };
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

function videoColumns(video: VideoScores | null): string {
	if (!video) return "";
	const q = video.quality === null ? "-" : video.quality.toFixed(2);
	const jump =
		video.brightnessJump === null ? "-" : video.brightnessJump.toFixed(2);
	return `${pad(video.shots, 7)}${pad(`${video.shotSec.mean.toFixed(1)}s`, 7)}${pad(`${video.shotSec.min.toFixed(1)}-${video.shotSec.max.toFixed(1)}s`, 11)}${pad(q, 9)}${pad(`${video.lowQualitySec.toFixed(1)}/${video.shakySec.toFixed(1)}s`, 12)}${pad(`${video.stutters} (${video.replays}r ${video.jumpCuts}j)`, 12)}${pad(video.sceneCutsInShots, 8)}${pad(`${video.clipsUsed}/${video.clipsTotal}`, 7)}${jump}`;
}

async function runReal(dir: string) {
	if (planner !== "local" && planner !== "fallback") {
		console.error("--real works with --planner local or fallback.");
		process.exit(2);
	}
	const realDays = loadRealDays(dir, onlyDays);
	if (realDays.length === 0) {
		console.log(
			`No tuning files in ${path.relative(process.cwd(), dir)}. On the phone: open a day's editor, Export, "Help tune the auto-edit", and put the file there.`,
		);
		return;
	}
	console.log(
		`\nreal days: ${realDays.length}   planner: ${planner}${planner === "local" ? ` (${matchModel})` : ""}\n`,
	);
	console.log(
		`${pad("day / cut", 42)}${pad("shots", 7)}${pad("mean", 7)}${pad("range", 11)}${pad("quality", 9)}${pad("poor/shaky", 12)}${pad("stutters", 12)}${pad("scenes", 8)}${pad("clips", 7)}bright`,
	);
	const report: unknown[] = [];
	for (const day of realDays) {
		const transcript = realTranscript(day);
		const footageClips = realFootage(day);
		const final = finalCut(day);
		const { rating, note } = day.data.feedback;
		const footageSec = usableClips(day).reduce(
			(sum, clip) => sum + (clip.type === "image" ? 3 : clip.plannedSec),
			0,
		);
		console.log(
			`${day.id}   day ${day.data.day.dayNumber}, ${day.data.clips.length} clips (${footageSec.toFixed(0)} s), ${day.data.voiceover?.durationSec.toFixed(1) ?? "?"} s voiceover, rated ${rating ?? "-"}/5${note ? `: "${note}"` : ""}`,
		);
		const unread = day.data.clips.filter((clip) => clip.error);
		if (unread.length)
			console.log(
				`    unread on the phone: ${unread.map((c) => `${c.name} (${c.error})`).join(", ")}`,
			);
		if (!transcript) {
			console.log("    no transcript: skipped\n");
			continue;
		}
		const catalog = realCatalog(day);
		const context = { transcript, catalog };
		let plan: EditPlan;
		let source = "";
		if (planner === "local") {
			const embedded = await realClipEmbeddings(day);
			source = embedded.source;
			const texts = sentenceTexts(context, template);
			const stored = storedSentenceVectors(day, matchModel, texts);
			const sentenceVectors =
				stored ?? (await (await getEmbedder()).embedTexts(texts));
			source += stored ? ", phone sentences" : "";
			plan = planOnDevice({
				context,
				model: matchModel,
				clips: embedded.clips,
				sentenceVectors,
			}).plan;
		} else {
			plan = fallbackOnlyPlan(context, "eval: fallback planner");
		}
		const cuts: Array<[string, CutShot[]]> = [
			[`replay (${planner}${source ? `, ${source}` : ""})`, cutFromPlan(plan)],
		];
		if (day.data.draft)
			cuts.push(["draft on the phone", cutFromPlan(day.data.draft.plan)]);
		if (final)
			cuts.push([
				day.data.final?.tweaked ? "final (tweaked)" : "final (as drafted)",
				final,
			]);
		const scored = cuts.map(([label, shots]) => ({
			label,
			video: scoreVideo({ shots, clips: footageClips }),
			agreement: final ? draftAgreement(shots, final) : null,
		}));
		for (const row of scored) {
			const agree =
				row.agreement && !row.label.startsWith("final")
					? `   same clip as final ${Math.round(row.agreement.sameClipShare * 100)}%`
					: "";
			console.log(`  ${pad(row.label, 40)}${videoColumns(row.video)}${agree}`);
		}
		if (day.data.draft) {
			const same = draftAgreement(
				cutFromPlan(plan),
				cutFromPlan(day.data.draft.plan),
			).sameClipShare;
			console.log(
				`  replay and the phone's draft show the same clip ${Math.round(same * 100)}% of the time${source === "phone, phone sentences" && same < 0.999 ? " (the planner has changed since this draft)" : ""}`,
			);
		}
		console.log("");
		report.push({
			day: day.id,
			dayNumber: day.data.day.dayNumber,
			build: day.data.build,
			rating,
			note,
			cuts: scored,
			plan,
		});
	}
	const resultsDir = path.join(FIXTURES_DIR, "results");
	mkdirSync(resultsDir, { recursive: true });
	const file = path.join(
		resultsDir,
		`real-${planner === "local" ? `local-${matchModel}` : planner}.json`,
	);
	writeFileSync(
		file,
		`${JSON.stringify({ at: new Date().toISOString(), planner, model: planner === "local" ? matchModel : null, settings: { ...LOCAL_PLANNER }, days: report }, null, 1)}\n`,
	);
	console.log(`Saved ${path.relative(process.cwd(), file)}`);
}

// ---------------------------------------------------------------- run

const pct = (n: number, d: number) =>
	d === 0 ? "n/a" : `${Math.round((100 * n) / d)}%`;
const pad = (s: string | number, n: number) => String(s).padEnd(n);

async function main() {
	if (realDir) return runReal(realDir);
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
		video: VideoScores | null;
		/** Footage over voiceover length: below 1, some reuse is unavoidable. */
		footageRatio: number;
		ms: number;
	}> = [];
	for (const day of days) {
		const { transcript, sentenceSpans } = scriptedTranscript(day);
		const catalog = await catalogFor(day);
		const footageClips = await footageFor(day);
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
			const video = footageClips
				? scoreVideo({ shots: cutFromPlan(plan), clips: footageClips })
				: null;
			const footageRatio =
				catalog.reduce((sum, clip) => sum + clip.durationSec, 0) /
				transcript.durationSec;
			rows.push({ day, run, plan, scores, video, footageRatio, ms });
		}
	}

	if (planner === "local") {
		console.log(
			`\nplanner: local   model: ${matchModel} (${LOCAL_MATCH_MODELS[matchModel].id})   footage: ${footage}   template: "${template}"${Object.keys(overrides).length ? `   set: ${option("set", "")}` : ""}\n`,
		);
		if (footage === "cards")
			console.log(
				"Note: cards show each scene's label as text, which the model can read. Use --footage photos for a fair score.\n",
			);
	} else {
		console.log(
			`\nplanner: ${planner}${planner === "claude" ? ` (${EDIT_DIRECTOR_VERSION})` : ""}   catalog: ${catalogSource}${catalogSource === "claude" ? ` (${CLIP_ANALYST_VERSION})` : ""}   model: ${usesClaude ? AI_MODEL : "none"}\n`,
		);
	}
	console.log(
		`${pad("day", 24)}${pad("valid", 7)}${pad("match", 12)}${pad("pacing", 12)}${pad("variety", 12)}${pad("shots", 7)}${pad("mean", 7)}${pad("origin", 10)}${pad("tries", 6)}${pad("fixes", 7)}${pad("quality", 9)}${pad("stutters", 10)}footage`,
	);
	for (const { day, run, plan, scores, video, footageRatio } of rows) {
		const name = runs > 1 ? `${day.id} #${run}` : day.id;
		const variety = scores.shots - scores.prematureReuse;
		console.log(
			`${pad(name, 24)}${pad(scores.valid ? "yes" : "NO", 7)}${pad(`${scores.matched}/${scores.sentences.length} ${pct(scores.matched, scores.sentences.length)}`, 12)}${pad(`${scores.paced}/${scores.shots} ${pct(scores.paced, scores.shots)}`, 12)}${pad(`${variety}/${scores.shots} ${pct(variety, scores.shots)}`, 12)}${pad(scores.shots, 7)}${pad(`${scores.meanShotSec.toFixed(1)}s`, 7)}${pad(plan.origin, 10)}${pad(plan.attempts, 6)}${pad(plan.repairs.length, 7)}${pad(video?.quality?.toFixed(2) ?? "-", 9)}${pad(video ? video.stutters : "-", 10)}${footageRatio.toFixed(1)}x`,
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
	const videos = rows.flatMap((row) => (row.video ? [row.video] : []));
	const meanQuality = videos.length
		? videos.reduce((sum, v) => sum + (v.quality ?? 0), 0) / videos.length
		: null;
	const stutters = videos.reduce((sum, v) => sum + v.stutters, 0);
	console.log(
		`\nOVERALL  coverage validity ${pct(total.valid, rows.length)} (${total.valid}/${rows.length})   match accuracy ${pct(total.matched, total.sentences)} (${total.matched}/${total.sentences})   pacing ${pct(total.paced, total.shots)}   variety ${pct(total.shots - total.premature, total.shots)}   face ${total.face.toFixed(1)} s`,
	);
	if (videos.length)
		console.log(
			`VIDEO    footage quality ${meanQuality?.toFixed(2)}   stutters ${stutters}   scene changes inside shots ${videos.reduce((sum, v) => sum + v.sceneCutsInShots, 0)}   (${videos.length} of ${rows.length} plans; generate clips to score the rest)`,
		);
	if (planner === "local") {
		const per = (ms: number, n: number) =>
			n ? `${(ms / n).toFixed(0)} ms` : "cached";
		console.log(
			`TIME     model load ${timing.loadMs ? `${(timing.loadMs / 1000).toFixed(1)} s` : "not needed"}, ${per(timing.frameMs, timing.frames)} per frame (${timing.frames} frames), ${per(timing.textMs, timing.sentences)} per sentence. Server CPU, not a phone.`,
		);
	}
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
		model: usesClaude
			? AI_MODEL
			: planner === "local"
				? LOCAL_MATCH_MODELS[matchModel].id
				: null,
		footage: planner === "local" ? footage : undefined,
		template: planner === "local" ? template : undefined,
		settings: planner === "local" ? { ...LOCAL_PLANNER } : undefined,
		timing: planner === "local" ? timing : undefined,
		prompts: {
			clipAnalyst: CLIP_ANALYST_VERSION,
			editDirector: EDIT_DIRECTOR_VERSION,
		},
		overall: { ...total, days: rows.length },
		usage: cost,
		days: rows.map(({ day, run, plan, scores, video, ms }) => ({
			day: day.id,
			run,
			ms: Math.round(ms),
			scores,
			video,
			plan,
		})),
	};
	const name =
		planner === "local"
			? `local-${matchModel}-${footage}`
			: `${planner}-${catalogSource}`;
	const file = path.join(resultsDir, `${name}.json`);
	writeFileSync(file, `${JSON.stringify(report, null, 1)}\n`);
	console.log(`\nSaved ${path.relative(process.cwd(), file)}`);
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
