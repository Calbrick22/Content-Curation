/**
 * Makes the fixture clips with ffmpeg and writes each day's scripted
 * transcript. Clips are generated, not committed: run `bun run fixtures`.
 *
 *   bun run fixtures                     # cards: coloured cards with the scene's label as text
 *   bun run fixtures -- --footage photos # photos: a slow pan across a real photo of each scene
 *
 * Photos come from Wikimedia Commons (listed with licence and author in
 * fixtures/days/photos.json) and are downloaded on first use, not committed.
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
	clipDurationSec,
	clipPath,
	dayDir,
	FIXTURES_DIR,
	type Footage,
	type FixtureScene,
	loadDays,
	scriptedTranscript,
} from "./fixtures";

const FONT_BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";
const FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
const force = process.argv.includes("--force");
const footageIndex = process.argv.indexOf("--footage");
const footage: Footage =
	footageIndex >= 0 && process.argv[footageIndex + 1] === "photos"
		? "photos"
		: "cards";

interface PhotoEntry {
	file: string;
	url: string;
	licence: string;
	author: string;
}
const PHOTOS_FILE = path.join(FIXTURES_DIR, "photos.json");
const PHOTO_CACHE = path.join(FIXTURES_DIR, "_photos");

async function photoFor(key: string): Promise<string> {
	const photos: Record<string, PhotoEntry> = JSON.parse(
		readFileSync(PHOTOS_FILE, "utf8"),
	);
	const entry = photos[key];
	if (!entry) throw new Error(`No photo "${key}" in photos.json`);
	mkdirSync(PHOTO_CACHE, { recursive: true });
	const file = path.join(PHOTO_CACHE, `${key}.jpg`);
	if (existsSync(file)) return file;
	// Gentle on the photo hosts: one download every few seconds.
	await new Promise((resolve) => setTimeout(resolve, 3000));
	for (let attempt = 1; ; attempt++) {
		const response = await fetch(entry.url, {
			headers: { "User-Agent": "daily-cut-fixtures/0.1 (eval test footage)" },
		});
		if (response.ok) {
			writeFileSync(file, new Uint8Array(await response.arrayBuffer()));
			return file;
		}
		// Commons rate-limits bursts; wait and try again.
		if (attempt >= 8) throw new Error(`${entry.url}: HTTP ${response.status}`);
		await new Promise((resolve) => setTimeout(resolve, attempt * 15000));
	}
}

/** A slow diagonal pan across the photo, cropped to 540x960. */
function panScene(scene: FixtureScene, photo: string, out: string) {
	const s = scene.seconds;
	execFileSync("ffmpeg", [
		"-v",
		"error",
		"-y",
		"-loop",
		"1",
		"-i",
		photo,
		"-t",
		String(s),
		"-r",
		"24",
		"-vf",
		[
			"scale=648:1152:force_original_aspect_ratio=increase",
			"crop=648:1152",
			`crop=540:960:x='(in_w-540)*t/${s}':y='(in_h-960)*t/${s}'`,
			"format=yuv420p",
		].join(","),
		"-c:v",
		"libx264",
		"-crf",
		"28",
		"-preset",
		"veryfast",
		out,
	]);
}

function drawScene(
	scene: FixtureScene,
	out: string,
	work: string,
	index: number,
) {
	const titleFile = path.join(work, `title-${index}.txt`);
	writeFileSync(titleFile, scene.title);
	const titleSize = Math.min(
		54,
		Math.floor(880 / Math.max(scene.title.length, 1)),
	);
	const light = /^#[c-f]/i.test(scene.bg);
	const colour = light ? "black" : "white";
	const filters = [
		`drawtext=fontfile=${FONT_BOLD}:textfile=${titleFile}:fontsize=${titleSize}:fontcolor=${colour}:x=(w-text_w)/2+12*sin(t*1.7):y=360`,
		...scene.lines.map((line, lineIndex) => {
			const lineFile = path.join(work, `line-${index}-${lineIndex}.txt`);
			writeFileSync(lineFile, line);
			return `drawtext=fontfile=${FONT}:textfile=${lineFile}:fontsize=32:fontcolor=${colour}@0.85:x=(w-text_w)/2:y=${470 + lineIndex * 56}+6*sin(t*2.3+${lineIndex})`;
		}),
	];
	execFileSync("ffmpeg", [
		"-v",
		"error",
		"-y",
		"-f",
		"lavfi",
		"-i",
		`color=c=${scene.bg}:s=540x960:r=24:d=${scene.seconds}`,
		"-vf",
		filters.join(","),
		"-c:v",
		"libx264",
		"-pix_fmt",
		"yuv420p",
		"-crf",
		"30",
		"-preset",
		"veryfast",
		out,
	]);
}

const onlyDays = process.argv
	.slice(2)
	.filter((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--footage");
for (const day of loadDays(onlyDays)) {
	mkdirSync(path.dirname(clipPath(day, "x", footage)), { recursive: true });
	const { transcript, sentenceSpans } = scriptedTranscript(day);
	writeFileSync(
		path.join(dayDir(day), "transcript.json"),
		`${JSON.stringify({ ...transcript, sentenceSpans }, null, 1)}\n`,
	);
	for (const clip of day.clips) {
		const out = clipPath(day, clip.id, footage);
		if (existsSync(out) && !force) continue;
		const work = mkdtempSync(path.join(tmpdir(), "daily-cut-fixture-"));
		try {
			const parts: string[] = [];
			for (const [index, scene] of clip.scenes.entries()) {
				const part = path.join(work, `scene-${index}.mp4`);
				if (footage === "photos") {
					if (!scene.photo) throw new Error(`${clip.id}: scene has no photo`);
					panScene(scene, await photoFor(scene.photo), part);
				} else {
					drawScene(scene, part, work, index);
				}
				parts.push(part);
			}
			if (parts.length === 1) {
				execFileSync("cp", [parts[0], out]);
			} else {
				const list = path.join(work, "list.txt");
				writeFileSync(list, parts.map((p) => `file '${p}'`).join("\n"));
				execFileSync("ffmpeg", [
					"-v",
					"error",
					"-y",
					"-f",
					"concat",
					"-safe",
					"0",
					"-i",
					list,
					"-c",
					"copy",
					out,
				]);
			}
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
		const probed = Number(
			execFileSync("ffprobe", [
				"-v",
				"error",
				"-show_entries",
				"format=duration",
				"-of",
				"csv=p=0",
				out,
			]).toString(),
		);
		if (Math.abs(probed - clipDurationSec(clip)) > 0.1) {
			throw new Error(
				`${day.id}/${clip.id}: expected ${clipDurationSec(clip)} s, got ${probed} s`,
			);
		}
	}
	console.log(
		`${day.id}: ${day.clips.length} ${footage} clips, voiceover ${transcript.durationSec} s, ${transcript.words.length} words`,
	);
}
