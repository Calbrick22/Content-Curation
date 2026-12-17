// Phase 3 check on an emulated iPhone: build an on-device draft, then read
// the editor's timeline and compare it with the saved plan. Shots must match
// the plan to the frame, clips must be muted and fill 9:16, the voiceover and
// captions must be there, and one undo must remove the whole draft. Then the
// project is opened in the editor (from storage) and screenshotted.
//
// Start the app (no Claude key needed), then:
//   VOICE_SECONDS=33 node scripts/check-draft-timeline.cjs http://localhost:3000 voice.wav OUT_DIR clip1.mp4 ...
const { chromium, devices } = require("playwright");
const path = require("node:path");
const fs = require("node:fs");

const [BASE, VOICE_WAV, OUT_DIR, ...CLIPS] = process.argv.slice(2);
const VOICE_SECONDS = Number(process.env.VOICE_SECONDS ?? 33);
const FRAME = 1 / 30;

function assert(condition, message) {
	if (!condition) throw new Error(message);
}

/** Reads the timeline, project settings and saved day from the page. */
async function snapshot(page) {
	return page.evaluate(async () => {
		const editor = window.__dailyCut.editor;
		const tracks = editor.scenes.getActiveScene().tracks;
		const settings = editor.project.getActive().settings;
		const days = await new Promise((resolve, reject) => {
			const open = indexedDB.open("daily-cut-days");
			open.onerror = () => reject(open.error);
			open.onsuccess = () => {
				const request = open.result
					.transaction("days")
					.objectStore("days")
					.getAll();
				request.onsuccess = () => resolve(request.result);
				request.onerror = () => reject(request.error);
			};
		});
		const toSec = (ticks) => ticks / 120000;
		const element = (e) => ({
			type: e.type,
			mediaId: e.mediaId ?? null,
			start: toSec(e.startTime),
			end: toSec(e.startTime + e.duration),
			trimStart: toSec(e.trimStart),
			trimEnd: toSec(e.trimEnd),
			sourceDuration: e.sourceDuration == null ? null : toSec(e.sourceDuration),
			muted: e.params.muted ?? null,
			scale: e.params["transform.scaleX"] ?? null,
			content: e.params.content ?? null,
		});
		const assets = Object.fromEntries(
			editor.media
				.getAssets()
				.map((a) => [a.id, { name: a.name, width: a.width, height: a.height }]),
		);
		return {
			settings: { canvasSize: settings.canvasSize, fps: settings.fps },
			main: tracks.main.elements.map(element),
			overlay: tracks.overlay.map((t) => ({
				name: t.name,
				elements: t.elements.map(element),
			})),
			audio: tracks.audio.map((t) => ({
				name: t.name,
				elements: t.elements.map(element),
			})),
			assets,
			day: days[days.length - 1],
			canUndo: editor.command.canUndo(),
		};
	});
}

function checkAgainstPlan(state) {
	const plan = state.day.draft.plan;
	const problems = [];
	const shots = plan.shots;
	if (state.main.length !== shots.length) {
		problems.push(`${state.main.length} clips on the timeline for ${shots.length} shots`);
	}
	let worst = 0;
	for (const [index, shot] of shots.entries()) {
		const el = state.main[index];
		if (!el) break;
		worst = Math.max(
			worst,
			Math.abs(el.start - shot.vStartSec),
			Math.abs(el.end - shot.vEndSec),
		);
		if (el.mediaId !== shot.clipId) problems.push(`shot ${index}: wrong clip`);
		if (index > 0 && Math.abs(el.start - state.main[index - 1].end) > 1e-9) {
			problems.push(`shot ${index}: gap or overlap`);
		}
		if (el.type === "video") {
			if (el.muted !== true) problems.push(`shot ${index}: not muted`);
			if (Math.abs(el.trimStart - shot.sourceInSec) > FRAME) {
				problems.push(`shot ${index}: source in ${el.trimStart} vs ${shot.sourceInSec}`);
			}
			const total = el.trimStart + (el.end - el.start) + el.trimEnd;
			if (Math.abs(total - el.sourceDuration) > 1e-6) {
				problems.push(`shot ${index}: trims don't add up`);
			}
		}
		const asset = state.assets[el.mediaId];
		if (asset?.width && asset?.height) {
			const canvas = state.settings.canvasSize;
			const contain = Math.min(canvas.width / asset.width, canvas.height / asset.height);
			const covered = Math.min(
				(asset.width * contain * el.scale) / canvas.width,
				(asset.height * contain * el.scale) / canvas.height,
			);
			if (covered < 0.999) problems.push(`shot ${index}: doesn't fill the frame`);
		}
	}
	if (worst > FRAME / 2 + 1e-9) {
		problems.push(`a cut is ${(worst * 1000).toFixed(1)} ms off the plan`);
	}
	return { problems, worstCutErrorMs: Number((worst * 1000).toFixed(2)) };
}

(async () => {
	fs.mkdirSync(OUT_DIR, { recursive: true });
	const browser = await chromium.launch({
		args: [
			"--use-fake-ui-for-media-stream",
			"--use-fake-device-for-media-stream",
			`--use-file-for-fake-audio-capture=${VOICE_WAV}`,
		],
	});
	const context = await browser.newContext({
		...devices["iPhone 15"],
		permissions: ["microphone"],
	});
	await context.addInitScript(() =>
		window.localStorage.setItem("dailyCut.debug", "1"),
	);
	const page = await context.newPage();
	const errors = [];
	const dialogs = [];
	page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
	page.on("console", (m) => {
		if (m.type() === "error") errors.push(`console: ${m.text().slice(0, 200)}`);
	});
	page.on("dialog", (dialog) => {
		dialogs.push(dialog.message());
		void dialog.accept();
	});
	const shot = (name, target = page) =>
		target.screenshot({ path: path.join(OUT_DIR, `timeline-${name}.png`) });
	const result = {};

	await page.goto(BASE, { waitUntil: "networkidle" });
	await page.getByTestId("clip-input").setInputFiles(CLIPS);
	await page
		.getByRole("list", { name: "Clips" })
		.getByRole("listitem")
		.nth(CLIPS.length - 1)
		.waitFor({ timeout: 60000 });
	await page.getByRole("button", { name: /Record voiceover/ }).click();
	await page.getByRole("button", { name: "Stop recording" }).waitFor();
	await page.waitForTimeout(VOICE_SECONDS * 1000);
	await page.getByRole("button", { name: "Stop recording" }).click();
	await page.getByTestId("transcript").waitFor({ timeout: 5 * 60 * 1000 });

	// Build: the draft goes straight onto the timeline.
	await page.getByRole("button", { name: "Build my draft" }).click();
	await page.getByTestId("draft-applied").waitFor({ timeout: 10 * 60 * 1000 });
	await shot("1-today-draft");
	let state = await snapshot(page);
	result.settings = state.settings;
	assert(
		state.settings.canvasSize.width === 1080 &&
			state.settings.canvasSize.height === 1920,
		`canvas ${JSON.stringify(state.settings.canvasSize)}`,
	);
	assert(
		state.settings.fps.numerator / state.settings.fps.denominator === 30,
		`fps ${JSON.stringify(state.settings.fps)}`,
	);
	const check = checkAgainstPlan(state);
	result.planCheck = check;
	assert(check.problems.length === 0, check.problems.join("; "));
	result.shots = state.main.length;
	result.voiceover = state.audio[0]?.elements[0];
	assert(
		result.voiceover && result.voiceover.start === 0,
		"voiceover missing or not at 0",
	);
	assert(
		Math.abs(result.voiceover.end - state.day.voiceover.durationSec) < 0.001,
		"voiceover length",
	);
	const captions = state.overlay.find((t) => t.name === "Captions");
	assert(captions && captions.elements.length > 3, "captions missing");
	result.captions = captions.elements.length;
	result.firstCaptions = captions.elements.slice(0, 6).map((c) => c.content);
	const title = state.overlay.find((t) => t.name === "Title");
	result.titleCard = title?.elements[0]?.content;
	assert(result.titleCard?.startsWith(`Day ${state.day.dayNumber}`), "title card");
	assert(state.canUndo, "nothing to undo");

	// One undo removes the whole draft; redo puts it back.
	await page.evaluate(() => window.__dailyCut.editor.command.undo());
	state = await snapshot(page);
	const left =
		state.main.length +
		state.overlay.reduce((n, t) => n + t.elements.length, 0) +
		state.audio.reduce((n, t) => n + t.elements.length, 0);
	result.elementsAfterUndo = left;
	assert(left === 0, `${left} elements left after one undo`);
	await page.evaluate(() => window.__dailyCut.editor.command.redo());
	state = await snapshot(page);
	assert(checkAgainstPlan(state).problems.length === 0, "redo didn't restore it");

	// Rebuilding an untouched draft doesn't ask before replacing it.
	await page.getByRole("button", { name: "Rebuild my draft" }).click();
	await page.getByTestId("draft-progress").waitFor();
	await page.getByTestId("draft-progress").waitFor({ state: "detached", timeout: 120000 });
	await page.getByTestId("draft-applied").waitFor();
	result.promptsOnUntouchedRebuild = dialogs.length;
	assert(dialogs.length === 0, `asked before rebuilding: ${dialogs.join(" | ")}`);

	// A tweak in the editor makes a rebuild ask first.
	await page.evaluate(() => {
		const editor = window.__dailyCut.editor;
		const tracks = editor.scenes.getActiveScene().tracks;
		const [first, ...rest] = tracks.main.elements;
		editor.timeline.updateTracks({
			...tracks,
			main: { ...tracks.main, elements: [{ ...first, params: { ...first.params, muted: false } }, ...rest] },
		});
	});
	await page.getByRole("button", { name: "Rebuild my draft" }).click();
	await page.getByTestId("draft-progress").waitFor();
	await page.getByTestId("draft-progress").waitFor({ state: "detached", timeout: 120000 });
	result.promptsAfterTweak = dialogs.slice();
	assert(dialogs.length === 1, "didn't ask before replacing a tweaked timeline");

	// Open in the editor: the timeline comes back from storage intact.
	await page.waitForTimeout(1500); // autosave
	const saved = await snapshot(page);
	await page.getByRole("link", { name: "Open in editor" }).click();
	await page.waitForURL(/\/editor\//);
	await page.waitForFunction(
		() => window.__dailyCut?.editor.project.getActiveOrNull() !== null,
		null,
		{ timeout: 60000 },
	);
	await page.waitForTimeout(3000);
	state = await snapshot(page);
	assert(
		JSON.stringify(state.main) === JSON.stringify(saved.main) &&
			JSON.stringify(state.overlay) === JSON.stringify(saved.overlay),
		"timeline changed between the Today screen and the editor",
	);
	await shot("2-editor-phone");

	// The rendered frame, with a wider window so the preview is larger.
	await page.setViewportSize({ width: 1180, height: 820 });
	const anyway = page.getByRole("button", { name: "Take a look anyway" });
	if (await anyway.isVisible().catch(() => false)) await anyway.click();
	await page.waitForTimeout(3000);
	for (const seconds of [1, 6, 14]) {
		await page.evaluate(
			(t) => window.__dailyCut.editor.playback.seek({ time: Math.round(t * 120000) }),
			seconds,
		);
		await page.waitForTimeout(1500);
		await shot(`3-preview-${seconds}s`);
	}

	result.errors = errors;
	console.log(JSON.stringify(result, null, 2));
	await browser.close();
	if (errors.length) process.exit(1);
})().catch((error) => {
	console.error(error);
	process.exit(1);
});
