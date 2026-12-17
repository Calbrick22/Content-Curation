/**
 * Draws the fixture clips with ffmpeg and writes each day's scripted
 * transcript. Clips are generated, not committed: run `bun run fixtures`.
 *
 * Each scene is a coloured 540x960 card with a big title and a few lines of
 * text, with the text drifting so frames aren't identical.
 */
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	clipDurationSec,
	clipPath,
	dayDir,
	type FixtureScene,
	loadDays,
	scriptedTranscript,
} from "./fixtures";

const FONT_BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";
const FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
const force = process.argv.includes("--force");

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

for (const day of loadDays(
	process.argv.slice(2).filter((a) => !a.startsWith("--")),
)) {
	mkdirSync(path.join(dayDir(day), "clips"), { recursive: true });
	const { transcript, sentenceSpans } = scriptedTranscript(day);
	writeFileSync(
		path.join(dayDir(day), "transcript.json"),
		`${JSON.stringify({ ...transcript, sentenceSpans }, null, 1)}\n`,
	);
	for (const clip of day.clips) {
		const out = clipPath(day, clip.id);
		if (existsSync(out) && !force) continue;
		const work = mkdtempSync(path.join(tmpdir(), "daily-cut-fixture-"));
		try {
			const parts = clip.scenes.map((scene, index) => {
				const part = path.join(work, `scene-${index}.mp4`);
				drawScene(scene, part, work, index);
				return part;
			});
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
		`${day.id}: ${day.clips.length} clips, voiceover ${transcript.durationSec} s, ${transcript.words.length} words`,
	);
}
