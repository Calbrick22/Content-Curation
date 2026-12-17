// Check for the day export used to tune the auto-edit, on an emulated
// phone: build a day (clips, fake-mic voiceover, on-device draft), change
// one shot in the phone editor, then make the tuning file from the Export
// sheet with a rating and a note. The file handed to the share sheet is
// saved to OUT_DIR and its contents are checked.
//
// Start the app, then:
//   DEVICE="iPhone 15" VOICE_SECONDS=33 node scripts/check-tuning-export.cjs http://localhost:3000 voice.wav OUT_DIR clip1.mp4 photo.jpg ...
// Then replay it: bun run eval -- --planner local --real OUT_DIR
const { chromium, devices } = require("playwright");
const path = require("node:path");
const fs = require("node:fs");
const zlib = require("node:zlib");

const [BASE, VOICE_WAV, OUT_DIR, ...CLIPS] = process.argv.slice(2);
const VOICE_SECONDS = Number(process.env.VOICE_SECONDS ?? 33);
const DEVICE = process.env.DEVICE ?? "iPhone 15";
const TAG = DEVICE.replace(/\W+/g, "-").toLowerCase();

function assert(condition, message) {
	if (!condition) throw new Error(`Check failed: ${message}`);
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
		window.__sharedFiles = [];
		navigator.canShare = (data) => Boolean(data?.files?.length);
		navigator.share = async (data) => {
			window.__sharedFiles.push(...(data.files ?? []));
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

	// --- A day with a draft
	await page.goto(`${BASE}/today`, { waitUntil: "networkidle" });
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
	await page.getByRole("button", { name: "Build my draft" }).click();
	await page.getByTestId("draft-applied").waitFor({ timeout: 10 * 60 * 1000 });

	// --- One change in the phone editor, so the final cut differs
	await page.getByRole("link", { name: "Review and export" }).click();
	await page.waitForURL(/\/editor\//);
	await page.getByRole("list", { name: "Shots" }).waitFor({ timeout: 60000 });
	await page.waitForTimeout(2500);
	// Move a cut, later if the clip before it has footage to spare, else
	// earlier; short test clips often allow neither, so try a few cuts.
	const fingerprint = () =>
		page.evaluate(() =>
			window.__dailyCut.editor.scenes
				.getActiveScene()
				.tracks.main.elements.map(
					(e) => `${e.mediaId}@${e.startTime}+${e.duration}`,
				)
				.join(","),
		);
	const untouched = await fingerprint();
	const shots = page.getByRole("list", { name: "Shots" }).getByRole("listitem");
	const count = await shots.count();
	search: for (let index = 0; index < Math.min(count - 1, 6); index++) {
		await shots.nth(index).getByRole("button").first().click();
		for (const way of ["later", "earlier"]) {
			await page.getByRole("button", { name: `Cut after: ${way}` }).click();
			await page.waitForTimeout(300);
			if ((await fingerprint()) !== untouched) {
				result.movedCut = { after: index + 1, way };
				break search;
			}
		}
	}
	assert((await fingerprint()) !== untouched, "couldn't move a cut");
	await page.waitForTimeout(1500);

	// --- The tuning file
	await page.getByRole("button", { name: "Export" }).click();
	const panel = page.getByTestId("tuning-panel");
	await panel.locator("summary").click();
	await panel.getByRole("button", { name: "4 out of 5" }).click();
	await panel
		.getByRole("textbox")
		.fill("Test note: the second cut felt early.");
	await shot("tuning-panel");
	const started = Date.now();
	await panel.getByRole("button", { name: "Make the tuning file" }).click();
	await page.getByTestId("tuning-progress").waitFor();
	await page.getByTestId("tuning-done").waitFor({ timeout: 10 * 60 * 1000 });
	result.buildSec = Number(((Date.now() - started) / 1000).toFixed(1));
	await shot("tuning-done");
	await panel.getByRole("button", { name: /Share the tuning file/ }).click();
	await page.waitForTimeout(500);

	const shared = await page.evaluate(async () => {
		const file = window.__sharedFiles[0];
		if (!file) return null;
		const bytes = new Uint8Array(await file.arrayBuffer());
		let text = "";
		for (let i = 0; i < bytes.length; i += 0x8000) {
			text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
		}
		return { name: file.name, type: file.type, base64: btoa(text) };
	});
	assert(shared, "nothing was handed to the share sheet");
	const out = path.join(OUT_DIR, shared.name);
	const raw = Buffer.from(shared.base64, "base64");
	fs.writeFileSync(out, raw);
	const json = shared.name.endsWith(".gz")
		? zlib.gunzipSync(raw).toString("utf8")
		: raw.toString("utf8");
	const data = JSON.parse(json);

	const clips = data.clips;
	result.file = {
		name: shared.name,
		type: shared.type,
		sizeMb: Number((raw.length / 1e6).toFixed(2)),
		unpackedMb: Number((json.length / 1e6).toFixed(2)),
	};
	result.clips = clips.map((c) => ({
		name: c.name,
		type: c.type,
		durationSec: c.durationSec,
		frames: c.analysis?.stats.length ?? 0,
		previews: c.previews.length,
		embedded: c.embeddings?.frames.length ?? 0,
		moments: c.moments.map(
			(m) =>
				`${m.startSec.toFixed(1)}-${m.endSec.toFixed(1)} ${m.motion} q${m.quality.toFixed(2)}`,
		),
		ms: c.ms,
		error: c.error,
	}));
	result.transcriptWords = data.transcript?.words.length ?? 0;
	result.draftShots = data.draft?.plan.shots.length ?? 0;
	result.finalShots = data.final?.shots.length ?? 0;
	result.tweaked = data.final?.tweaked;
	result.feedback = data.feedback;
	result.sentenceVectors = data.sentences?.vectors.length ?? 0;

	assert(
		data.kind === "daily-cut-tuning-day" && data.version === 1,
		"wrong kind or version",
	);
	assert(clips.length === CLIPS.length, "not every clip is in the file");
	for (const c of clips) {
		assert(!c.error, `${c.name} couldn't be read: ${c.error}`);
		assert(c.previews.length > 0, `${c.name} has no previews`);
		assert(c.moments.length > 0, `${c.name} has no moments`);
		assert(
			c.embeddings && c.embeddings.frames.length > 0,
			`${c.name} has no frame vectors`,
		);
		if (c.type === "video") {
			assert(
				c.analysis.stats.length >= Math.floor(c.durationSec * 4) - 1,
				`${c.name}: too few analysis frames`,
			);
			assert(
				c.analysis.changes.length === c.analysis.stats.length - 1,
				`${c.name}: changes don't line up`,
			);
			const perSec = c.previews.length / c.durationSec;
			assert(
				perSec > 1.5 && perSec < 2.5,
				`${c.name}: ${perSec.toFixed(1)} previews a second`,
			);
		}
	}
	assert(
		result.sentenceVectors > 0,
		"the phone's sentence vectors are missing",
	);
	assert(result.transcriptWords > 10, "transcript missing");
	assert(
		result.draftShots > 0 && result.finalShots > 0,
		"draft or final cut missing",
	);
	assert(
		data.final.tweaked === true,
		"the change in the editor wasn't noticed",
	);
	assert(
		data.feedback.rating === 4 && /second cut/.test(data.feedback.note),
		"rating or note missing",
	);
	assert(!/"(blob|file|audio)":/.test(json), "the file seems to hold media");

	result.errors = errors;
	console.log(JSON.stringify(result, null, 2));
	await browser.close();
	if (errors.length) process.exit(1);
})().catch((error) => {
	console.error(error);
	process.exit(1);
});
