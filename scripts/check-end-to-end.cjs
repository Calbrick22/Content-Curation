// Phase 4 check: the whole daily flow on an emulated phone, from picking
// clips to an exported MP4 handed to the share sheet.
//
//   Today: pick clips, record a voiceover (fake mic), transcribe, build the
//   on-device draft (laid out on the timeline).
//   Phone editor: swap a shot's clip, move a cut, edit a caption, undo,
//   scrub and play.
//   Export: make the MP4, check it with ffprobe, share it (navigator.share
//   is stubbed to record what it was given; headless Chromium has no sheet).
//   History: the day, its streak and its video.
//
// Screenshots of every screen go to OUT_DIR. Start the app, then:
//   DEVICE="iPhone 15" VOICE_SECONDS=33 node scripts/check-end-to-end.cjs http://localhost:3000 voice.wav OUT_DIR clip1.mp4 ...
const { chromium, devices } = require("playwright");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");

const [BASE, VOICE_WAV, OUT_DIR, ...CLIPS] = process.argv.slice(2);
const VOICE_SECONDS = Number(process.env.VOICE_SECONDS ?? 33);
const DEVICE = process.env.DEVICE ?? "iPhone 15";
const TAG = DEVICE.replace(/\W+/g, "-").toLowerCase();

function assert(condition, message) {
	if (!condition) throw new Error(message);
}

async function tracks(page) {
	return page.evaluate(() => {
		const editor = window.__dailyCut.editor;
		const t = editor.scenes.getActiveScene().tracks;
		const el = (e) => ({
			id: e.id,
			name: e.name,
			mediaId: e.mediaId ?? null,
			start: e.startTime / 120000,
			duration: e.duration / 120000,
			trimStart: e.trimStart / 120000,
			content: e.params.content ?? null,
		});
		return {
			main: t.main.elements.map(el),
			captions: (t.overlay.find((x) => x.name === "Captions")?.elements ?? []).map(el),
			fades: (t.overlay.find((x) => x.name === "Transitions")?.elements ?? []).map(el),
			overlayOrder: t.overlay.map((x) => x.name),
			zooms: t.main.elements.filter((e) => e.animations?.["transform.scaleX"]).length,
			time: editor.playback.getCurrentTime() / 120000,
			playing: editor.playback.getIsPlaying(),
		};
	});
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
		...devices[DEVICE],
		permissions: ["microphone"],
	});
	await context.addInitScript(() => {
		window.localStorage.setItem("dailyCut.debug", "1");
		window.__shared = [];
		navigator.canShare = (data) => Boolean(data?.files?.length);
		navigator.share = async (data) => {
			window.__shared.push(
				(data.files ?? []).map((f) => ({ name: f.name, type: f.type, size: f.size })),
			);
		};
	});
	const page = await context.newPage();
	const errors = [];
	page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
	page.on("console", (m) => {
		if (m.type() === "error") errors.push(`console: ${m.text().slice(0, 300)}`);
	});
	page.on("dialog", (dialog) => void dialog.accept());
	const shot = (name) =>
		page.screenshot({ path: path.join(OUT_DIR, `${TAG}-${name}.png`) });
	const result = { device: DEVICE };
	const timer = () => {
		const started = Date.now();
		return () => Number(((Date.now() - started) / 1000).toFixed(1));
	};

	// --- Today
	await page.goto(`${BASE}/today`, { waitUntil: "networkidle" });
	await shot("01-today-empty");
	await page.getByTestId("clip-input").setInputFiles(CLIPS);
	await page
		.getByRole("list", { name: "Clips" })
		.getByRole("listitem")
		.nth(CLIPS.length - 1)
		.waitFor({ timeout: 60000 });
	await page.getByRole("button", { name: /Record voiceover/ }).click();
	await page.getByRole("button", { name: "Stop recording" }).waitFor();
	await shot("02-recording");
	await page.waitForTimeout(VOICE_SECONDS * 1000);
	await page.getByRole("button", { name: "Stop recording" }).click();
	let elapsed = timer();
	await page.getByTestId("transcript").waitFor({ timeout: 5 * 60 * 1000 });
	result.transcribeSec = elapsed();
	elapsed = timer();
	await page.getByRole("button", { name: "Build my draft" }).click();
	await page.getByTestId("draft-applied").waitFor({ timeout: 10 * 60 * 1000 });
	result.draftSec = elapsed();
	result.draftMatches = await page.getByTestId("draft-matches").innerText().catch(() => null);
	result.footageTip = await page.getByTestId("footage-tip").innerText().catch(() => null);
	await page.screenshot({ path: path.join(OUT_DIR, `${TAG}-03-today-draft.png`), fullPage: true });

	// --- Phone editor
	await page.getByRole("link", { name: "Review and export" }).click();
	await page.waitForURL(/\/editor\//);
	await page.getByRole("list", { name: "Shots" }).waitFor({ timeout: 60000 });
	await page.waitForTimeout(2500);
	await shot("04-editor");
	let state = await tracks(page);
	const before = state;
	result.shots = state.main.length;
	result.shotLengths = state.main.map((s) => Number(s.duration.toFixed(2)));
	result.shotClips = state.main.map((s) => s.mediaId);
	result.fades = state.fades.length;
	result.zooms = state.zooms;
	result.overlayOrder = state.overlayOrder;
	// No clip may be on screen twice at once: the player decodes each clip at
	// one point in time, so one copy would freeze.
	const onScreen = [...state.main, ...state.fades];
	for (const x of onScreen) {
		for (const y of onScreen) {
			if (x === y || x.mediaId !== y.mediaId) continue;
			const overlap = Math.min(x.start + x.duration, y.start + y.duration) - Math.max(x.start, y.start);
			assert(overlap <= 1e-6, `${x.name} and ${y.name} show the same clip at once`);
		}
	}
	// Clip lengths are the picture's own, not the sound's.
	result.clipLengths = await page.evaluate(() =>
		window.__dailyCut.editor.media
			.getAssets()
			.filter((a) => a.type === "video")
			.map((a) => [a.name, a.duration]),
	);
	for (const fade of state.fades) {
		const index = Number(fade.name.replace("Crossfade ", ""));
		const cut = state.main[index].start;
		// Either the incoming shot starts early, or the outgoing one runs on.
		const touches = Math.abs(fade.start + fade.duration - cut) < 1e-6 || Math.abs(fade.start - cut) < 1e-6;
		assert(touches, `fade into shot ${index} isn't at its cut`);
	}
	for (let i = 1; i < state.main.length; i++) {
		const sameClip = state.main[i].mediaId === state.main[i - 1].mediaId;
		const carriesOn = Math.abs(state.main[i - 1].trimStart + state.main[i - 1].duration - state.main[i].trimStart) < 0.02;
		assert(!(sameClip && !carriesOn && state.main[i].trimStart < state.main[i - 1].trimStart + state.main[i - 1].duration), `shot ${i} replays the footage just shown`);
	}

	// Swap the second shot's clip.
	const shots = page.getByRole("list", { name: "Shots" }).getByRole("listitem");
	await shots.nth(1).getByRole("button").first().click();
	await page.getByRole("button", { name: "Swap clip" }).click();
	await page.waitForTimeout(500);
	await shot("05-swap");
	const options = page.getByRole("listbox", { name: "Pick a clip" }).getByRole("option");
	const count = await options.count();
	let swappedTo = null;
	for (let i = 0; i < count; i++) {
		if ((await options.nth(i).getAttribute("aria-selected")) === "true") continue;
		swappedTo = await options.nth(i).getAttribute("aria-label");
		await options.nth(i).click();
		const alert = await page.getByRole("alert").textContent({ timeout: 500 }).catch(() => null);
		if (!alert) break;
		swappedTo = null; // that clip was too short; try the next
	}
	state = await tracks(page);
	assert(swappedTo && state.main[1].mediaId !== before.main[1].mediaId, "swap didn't change the clip");
	assert(state.main[1].start === before.main[1].start && state.main[1].duration === before.main[1].duration, "swap moved the shot");
	result.swappedTo = swappedTo;

	// Move the cut after it a tenth of a second later.
	await page.getByRole("button", { name: "Cut after: later" }).click();
	const nudged = await tracks(page);
	assert(Math.abs(nudged.main[1].duration - before.main[1].duration - 0.1) < 1e-6, "nudge didn't lengthen the shot by 0.1 s");
	assert(Math.abs(nudged.main[2].start - before.main[2].start - 0.1) < 1e-6, "nudge didn't move the next shot");
	await shot("06-shot-tools");

	// Undo the nudge, then the swap.
	await page.getByRole("button", { name: "Undo" }).click();
	state = await tracks(page);
	assert(Math.abs(state.main[1].duration - before.main[1].duration) < 1e-9, "undo didn't revert the nudge");
	await page.getByRole("button", { name: "Undo" }).click();
	state = await tracks(page);
	assert(state.main[1].mediaId === before.main[1].mediaId, "undo didn't revert the swap");
	await page.getByRole("button", { name: "Redo" }).click();
	state = await tracks(page);
	assert(state.main[1].mediaId !== before.main[1].mediaId, "redo didn't bring the swap back");

	// Edit the first caption.
	await page.getByRole("tab", { name: "captions" }).click();
	const firstCaption = page.getByRole("textbox", { name: /^Caption at/ }).first();
	await firstCaption.fill("Day one of shipping");
	await firstCaption.press("Enter");
	await page.waitForTimeout(300);
	state = await tracks(page);
	const edited = state.captions.find((c) => c.id === before.captions[0].id);
	assert(edited && edited.content.replace(/\n/g, " ") === "Day one of shipping", `caption is "${edited?.content}"`);
	result.editedCaption = edited.content;
	await shot("07-captions");

	// Scrub and play.
	await page.getByRole("tab", { name: "shots" }).click();
	await page.getByRole("slider", { name: "Scrub" }).fill("12");
	state = await tracks(page);
	assert(Math.abs(state.time - 12) < 0.05, `scrub went to ${state.time}`);
	await page.getByRole("button", { name: "Play" }).click();
	await page.waitForTimeout(1500);
	state = await tracks(page);
	assert(state.playing && state.time > 12.3, `playback at ${state.time}, playing ${state.playing}`);
	await page.getByRole("button", { name: "Pause" }).click();
	await shot("08-scrubbed");

	// --- Export and share
	const finalState = await tracks(page);
	await page.waitForTimeout(1200); // autosave
	await page.getByRole("button", { name: "Export" }).click();
	await shot("09-export-sheet");
	elapsed = timer();
	await page.getByRole("button", { name: "Make the video" }).click();
	await page.getByTestId("export-progress").waitFor();
	await page.waitForTimeout(1500);
	await shot("10-exporting");
	await page.getByTestId("export-done").waitFor({ timeout: 15 * 60 * 1000 });
	result.exportSec = elapsed();
	await shot("11-export-done");
	await page.getByRole("button", { name: /Share to TikTok/ }).click();
	await page.waitForTimeout(500);
	result.shared = await page.evaluate(() => window.__shared);
	assert(result.shared.length === 1 && result.shared[0][0].type === "video/mp4", "share sheet wasn't given the MP4");

	// Pull the saved MP4 out of IndexedDB and check it.
	const base64 = await page.evaluate(
		() =>
			new Promise((resolve, reject) => {
				const open = indexedDB.open("daily-cut-exports");
				open.onerror = () => reject(open.error);
				open.onsuccess = () => {
					const request = open.result.transaction("exports").objectStore("exports").getAll();
					request.onsuccess = async () => {
						const bytes = new Uint8Array(await request.result[0].blob.arrayBuffer());
						let text = "";
						for (let i = 0; i < bytes.length; i += 0x8000) {
							text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
						}
						resolve(btoa(text));
					};
				};
			}),
	);
	const mp4 = path.join(OUT_DIR, `${TAG}-export.mp4`);
	fs.writeFileSync(mp4, Buffer.from(base64, "base64"));
	const probe = JSON.parse(
		execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", mp4]).toString(),
	);
	const video = probe.streams.find((s) => s.codec_type === "video");
	const audio = probe.streams.find((s) => s.codec_type === "audio");
	result.mp4 = {
		sizeMb: Number((fs.statSync(mp4).size / 1e6).toFixed(2)),
		durationSec: Number(Number(probe.format.duration).toFixed(2)),
		video: video && `${video.codec_name} ${video.width}x${video.height} ${video.r_frame_rate}`,
		audio: audio && `${audio.codec_name} ${audio.sample_rate} Hz`,
	};
	assert(video && video.width === 1080 && video.height === 1920, "not 1080x1920");
	assert(audio, "no audio track");
	assert(Math.abs(Number(probe.format.duration) - before.main.reduce((t, s) => Math.max(t, s.start + s.duration), 0)) < 0.5, "wrong length");
	for (const second of [1, 6, 14]) {
		execFileSync("ffmpeg", ["-v", "error", "-y", "-ss", String(second), "-i", mp4, "-frames:v", "1", "-vf", "scale=360:-1", path.join(OUT_DIR, `${TAG}-frame-${second}s.png`)]);
	}
	// A crossfade in the export: frames before, in the middle of and after it.
	// In the middle, the picture should sit between the two shots.
	const fade = finalState.fades[0];
	if (fade) {
		const grab = (t, name) => {
			const file = path.join(OUT_DIR, `${TAG}-fade-${name}.png`);
			execFileSync("ffmpeg", ["-v", "error", "-y", "-ss", t.toFixed(3), "-i", mp4, "-frames:v", "1", "-vf", "scale=90:160", file]);
			return execFileSync("ffmpeg", ["-v", "error", "-i", file, "-f", "rawvideo", "-pix_fmt", "gray", "-"]);
		};
		const a = grab(fade.start - 0.15, "before");
		const m = grab(fade.start + fade.duration / 2, "middle");
		const b = grab(fade.start + fade.duration + 0.15, "after");
		let apart = 0;
		let offMix = 0;
		for (let i = 0; i < a.length; i++) {
			apart += Math.abs(a[i] - b[i]);
			offMix += Math.abs(m[i] - (a[i] + b[i]) / 2);
		}
		result.fadeCheck = {
			at: Number(fade.start.toFixed(2)),
			shotsApart: Number((apart / a.length).toFixed(1)),
			middleFromMix: Number((offMix / a.length).toFixed(1)),
		};
		assert(result.fadeCheck.middleFromMix < result.fadeCheck.shotsApart * 0.6, "the middle of the fade doesn't look like a mix of the two shots");
	}
	await page.getByRole("button", { name: "Done" }).click();

	// --- History
	await page.goto(`${BASE}/days`, { waitUntil: "networkidle" });
	await page.getByRole("list", { name: "Days" }).waitFor();
	result.history = await page.getByRole("list", { name: "Days" }).getByRole("listitem").first().innerText();
	result.stats = await page.getByTestId("stats").innerText();
	assert(/Video made/.test(result.history), "history doesn't show the video");
	assert(/1 day/.test(result.stats), "streak not counted");
	await shot("12-history");
	await page.goto(`${BASE}/today`, { waitUntil: "networkidle" });
	result.todayStreak = await page.getByTestId("streak").innerText();
	await shot("13-today-done");

	result.errors = errors;
	console.log(JSON.stringify(result, null, 2));
	await browser.close();
	if (errors.length) process.exit(1);
})().catch((error) => {
	console.error(error);
	process.exit(1);
});
