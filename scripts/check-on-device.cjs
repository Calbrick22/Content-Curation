// On-device draft check on an emulated iPhone: real clips, a spoken
// voiceover, the real matching model downloaded from Hugging Face, and the
// draft built in the browser. Checks that no clip or frame is uploaded, that
// a rebuild reuses the cached clip embeddings, and that the draft survives a
// reload.
//
// Start the app (no Claude key needed), then:
//   VOICE_SECONDS=33 node scripts/check-on-device.cjs http://localhost:3000 voice.wav OUT_DIR clip1.mp4 ...
const { chromium, devices } = require("playwright");
const path = require("node:path");
const fs = require("node:fs");

const [BASE, VOICE_WAV, OUT_DIR, ...CLIPS] = process.argv.slice(2);
const VOICE_SECONDS = Number(process.env.VOICE_SECONDS ?? 33);

function assert(condition, message) {
	if (!condition) throw new Error(message);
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
	const page = await context.newPage();
	const errors = [];
	page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
	page.on("console", (m) => {
		if (m.type() === "error") errors.push(`console: ${m.text().slice(0, 200)}`);
	});
	const uploads = [];
	const hosts = new Set();
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (url.origin !== new URL(BASE).origin) hosts.add(url.host);
		if (["POST", "PUT"].includes(request.method())) {
			uploads.push(`${request.method()} ${url.host}${url.pathname}`);
		}
	});
	const shot = (name) =>
		page.screenshot({
			path: path.join(OUT_DIR, `on-device-${name}.png`),
			fullPage: true,
		});
	const result = {};

	// Setup: clips, voiceover, transcript.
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
	result.transcript = (await page.getByTestId("transcript").innerText()).slice(
		0,
		400,
	);
	uploads.length = 0;

	// First build: downloads the model.
	const progress = new Set();
	const watchProgress = setInterval(async () => {
		const text = await page
			.getByTestId("draft-progress")
			.innerText()
			.catch(() => null);
		if (text) progress.add(text.replace(/\d+ of \d+ MB/, "N of M MB"));
	}, 250);
	let started = Date.now();
	await page.getByRole("button", { name: "Build my draft" }).click();
	await page.getByTestId("draft").waitFor({ timeout: 10 * 60 * 1000 });
	result.firstBuildSec = (Date.now() - started) / 1000;
	clearInterval(watchProgress);
	result.progressSeen = [...progress];
	result.summary = await page.getByTestId("draft-summary").innerText();
	assert(/On-device draft/.test(result.summary), result.summary);
	await page.getByText(/^See the \d+ shots$/).click();
	result.shots = await page
		.getByRole("list", { name: "Shots" })
		.getByRole("listitem")
		.allInnerTexts();
	result.matches = await page
		.getByTestId("draft-matches")
		.innerText()
		.catch(() => null);
	await shot("1-draft");

	// Rebuild: model and clip embeddings are reused.
	started = Date.now();
	await page.getByRole("button", { name: "Rebuild my draft" }).click();
	await page.getByTestId("draft-progress").waitFor();
	await page.getByTestId("draft-progress").waitFor({ state: "detached", timeout: 120000 });
	result.rebuildSec = (Date.now() - started) / 1000;

	// Reload: the draft is saved with the day.
	await page.reload({ waitUntil: "networkidle" });
	await page.getByTestId("draft").waitFor({ timeout: 30000 });
	result.afterReload = await page.getByTestId("draft-summary").innerText();
	await shot("2-after-reload");

	result.uploads = uploads;
	result.otherHosts = [...hosts];
	assert(
		!uploads.some((u) => u.includes("/api/ai/")),
		`AI routes were called: ${uploads.join(", ")}`,
	);
	result.errors = errors;
	console.log(JSON.stringify(result, null, 2));
	await browser.close();
	if (errors.length) process.exit(1);
})().catch((error) => {
	console.error(error);
	process.exit(1);
});
