// Phase 1 check: the Today flow on emulated phones, with a fake microphone.
//
// For each device it picks clips, records a voiceover (the WAV is played
// into a fake microphone), waits for the word-timed transcript, reloads to
// check everything persisted, and opens the editor. It prints timings and
// saves a screenshot of each step next to OUT_DIR.
//
// Needs Playwright (Chromium) and a running app. Make the inputs with Piper
// and ffmpeg (see DECISIONS.md, Phase 1), then:
//   node scripts/check-today.cjs http://localhost:3000 voice.wav OUT_DIR clip1.mp4 clip2.mp4 ...
//
// Limits: Chromium with phone viewport, touch and user agent, not real
// Safari or a real phone. CPU throttling is a rough stand-in for a phone.
const { chromium, devices } = require("playwright");
const path = require("node:path");
const fs = require("node:fs");

const [BASE, VOICE_WAV, OUT_DIR, ...CLIPS] = process.argv.slice(2);
const VOICE_SECONDS = Number(process.env.VOICE_SECONDS ?? 37);
const EXPECT_WORDS = (process.env.EXPECT_WORDS ?? "dashboard,canal,workshop")
	.split(",")
	.filter(Boolean);

const ONLY = process.env.ONLY;
const RUNS = [
	{ name: "iphone", device: devices["iPhone 15"], cpuThrottle: 1, retake: false },
	{ name: "pixel", device: devices["Pixel 7"], cpuThrottle: 4, retake: true },
];

function assert(condition, message) {
	if (!condition) throw new Error(message);
}

async function waitForTranscript(page, label) {
	// Times the model-loading and transcribing stages separately by watching
	// the status text.
	const started = Date.now();
	let transcribingAt = null;
	while (Date.now() - started < 10 * 60 * 1000) {
		if (await page.getByTestId("transcript").count()) break;
		const failed = page.getByText(/Transcription failed/);
		if (await failed.count()) throw new Error(await failed.first().innerText());
		if (!transcribingAt && (await page.getByText(/Transcribing/).count())) {
			transcribingAt = Date.now();
		}
		await page.waitForTimeout(200);
	}
	assert(await page.getByTestId("transcript").count(), `${label}: no transcript after 10 minutes`);
	const total = (Date.now() - started) / 1000;
	const transcribe = transcribingAt ? (Date.now() - transcribingAt) / 1000 : null;
	return { total, transcribe, load: transcribe === null ? null : total - transcribe };
}

async function record(page, seconds) {
	await page.getByRole("button", { name: /Record (voiceover|again)/ }).click();
	await page.getByRole("button", { name: "Stop recording" }).waitFor();
	await page.waitForTimeout(seconds * 1000);
	await page.getByRole("button", { name: "Stop recording" }).click();
}

async function runDevice(browser, run) {
	const shot = async (page, step) =>
		page.screenshot({ path: path.join(OUT_DIR, `${run.name}-${step}.png`), fullPage: true });
	const context = await browser.newContext({ ...run.device, permissions: ["microphone"] });
	const page = await context.newPage();
	const errors = [];
	page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
	page.on("console", (m) => {
		if (m.type() === "error") errors.push(`console: ${m.text().slice(0, 300)}`);
	});
	page.on("response", (r) => {
		if (r.status() >= 400) errors.push(`http ${r.status()}: ${r.url().slice(0, 200)}`);
	});
	if (run.cpuThrottle > 1) {
		const cdp = await context.newCDPSession(page);
		await cdp.send("Emulation.setCPUThrottlingRate", { rate: run.cpuThrottle });
	}
	const result = { device: run.name, cpuThrottle: run.cpuThrottle };

	await page.goto(BASE, { waitUntil: "networkidle" });
	assert(page.url().endsWith("/today"), `home should open /today, got ${page.url()}`);
	await page.getByRole("heading", { name: "Day 1" }).waitFor();
	await shot(page, "1-empty");

	await page.getByTestId("clip-input").setInputFiles(CLIPS);
	await page.getByRole("list", { name: "Clips" }).getByRole("listitem").nth(CLIPS.length - 1).waitFor({ timeout: 60000 });
	await shot(page, "2-clips");

	await page.getByRole("button", { name: /Record voiceover/ }).click();
	await page.getByRole("button", { name: "Stop recording" }).waitFor();
	await page.waitForTimeout(3000);
	await shot(page, "3-recording");
	// Sample the level meter while speech is playing into the microphone.
	const levels = [];
	for (let i = 0; i < 20; i++) {
		levels.push(Number(await page.getByTestId("level-meter").getAttribute("data-level")));
		await page.waitForTimeout(150);
	}
	result.levelMeter = { max: Math.max(...levels), median: levels.sort((a, b) => a - b)[10] };
	assert(result.levelMeter.max > 0.15, `${run.name}: level meter barely moved (max ${result.levelMeter.max})`);
	assert(
		await page.getByRole("button", { name: "Stop recording" }).isVisible(),
		`${run.name}: stop button not visible while recording`,
	);
	await page.waitForTimeout((VOICE_SECONDS - 6) * 1000);
	await page.getByRole("button", { name: "Stop recording" }).click();

	result.firstTranscription = await waitForTranscript(page, run.name);
	const transcript = await page.getByTestId("transcript").innerText();
	result.stats = await page.getByTestId("transcript-stats").innerText();
	for (const word of EXPECT_WORDS) {
		assert(transcript.toLowerCase().includes(word), `${run.name}: transcript is missing "${word}"`);
	}
	await page.getByTestId("voiceover-player").waitFor();
	await shot(page, "4-transcript");

	await page.reload({ waitUntil: "networkidle" });
	await page.getByTestId("transcript").waitFor({ timeout: 30000 });
	const clipsAfterReload = await page.getByRole("list", { name: "Clips" }).getByRole("listitem").count();
	assert(clipsAfterReload === CLIPS.length, `${run.name}: ${clipsAfterReload} clips after reload`);
	assert(await page.getByTestId("voiceover-player").count(), `${run.name}: voiceover missing after reload`);
	result.persistedAfterReload = true;

	if (run.retake) {
		await record(page, 6);
		// The old transcript must go away before the new one is ready.
		await page.getByTestId("transcript").waitFor({ state: "detached", timeout: 10000 });
		result.retakeTranscription = await waitForTranscript(page, `${run.name} retake`);
		const retakeText = await page.getByTestId("transcript").innerText();
		await shot(page, "5-retake");
		assert(retakeText !== transcript, `${run.name}: transcript unchanged after retake`);
		result.retakeTranscript = retakeText.split("\n").slice(0, 2).join(" | ");
	}

	await page.getByRole("link", { name: /Open in editor/ }).click();
	await page.waitForURL(/\/editor\//);
	await page.waitForTimeout(1500);
	await shot(page, "6-editor");

	result.browserErrors = errors;
	await context.close();
	return result;
}

(async () => {
	fs.mkdirSync(OUT_DIR, { recursive: true });
	const browser = await chromium.launch({
		args: [
			"--use-fake-ui-for-media-stream",
			"--use-fake-device-for-media-stream",
			`--use-file-for-fake-audio-capture=${path.resolve(VOICE_WAV)}`,
		],
	});
	let failed = false;
	for (const run of RUNS.filter((r) => !ONLY || r.name === ONLY)) {
		try {
			console.log(JSON.stringify(await runDevice(browser, run), null, 2));
		} catch (error) {
			failed = true;
			console.log(`FAILED (${run.name}): ${error.message.split("\n")[0]}`);
		}
	}
	await browser.close();
	process.exitCode = failed ? 1 : 0;
})();
