// Phase 2 check: the "Build my draft" step on an emulated iPhone.
//
// Part A runs against the real server with a passcode set and no Claude
// credentials: the passcode gate (wrong, then right), frame sampling in the
// browser (checked on the real request), the server answering "not
// configured", and the simple draft built in code.
// Part B mocks the two AI routes in the browser to check the AI path: the
// draft, the cost panel, and that a rebuild reuses cached clip descriptions.
//
// Start the app with DAILY_CUT_PASSCODE set and no Claude key, then:
//   PASSCODE=... node scripts/check-draft.cjs http://localhost:3000 voice.wav OUT_DIR clip1.mp4 ...
const { chromium, devices } = require("playwright");
const path = require("node:path");
const fs = require("node:fs");

const [BASE, VOICE_WAV, OUT_DIR, ...CLIPS] = process.argv.slice(2);
const PASSCODE = process.env.PASSCODE;
const VOICE_SECONDS = Number(process.env.VOICE_SECONDS ?? 37);

function assert(condition, message) {
	if (!condition) throw new Error(message);
}

/** Width and height from a JPEG's start-of-frame marker. */
function jpegSize(base64) {
	const bytes = Buffer.from(base64, "base64");
	for (let i = 2; i < bytes.length - 9; ) {
		if (bytes[i] !== 0xff) return null;
		const marker = bytes[i + 1];
		const length = bytes.readUInt16BE(i + 2);
		if (marker >= 0xc0 && marker <= 0xc3) {
			return { height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7) };
		}
		i += 2 + length;
	}
	return null;
}

(async () => {
	assert(PASSCODE, "set PASSCODE to the server's DAILY_CUT_PASSCODE");
	fs.mkdirSync(OUT_DIR, { recursive: true });
	const browser = await chromium.launch({
		args: [
			"--use-fake-ui-for-media-stream",
			"--use-fake-device-for-media-stream",
			`--use-file-for-fake-audio-capture=${VOICE_WAV}`,
		],
	});
	const context = await browser.newContext({ ...devices["iPhone 15"], permissions: ["microphone"] });
	const page = await context.newPage();
	const errors = [];
	page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
	page.on("console", (m) => {
		if (m.type() === "error") errors.push(`console: ${m.text().slice(0, 200)}`);
	});
	const shot = (name) => page.screenshot({ path: path.join(OUT_DIR, `draft-${name}.png`), fullPage: true });
	const result = {};

	// Setup: clips, voiceover, transcript.
	await page.goto(BASE, { waitUntil: "networkidle" });
	await page.getByTestId("clip-input").setInputFiles(CLIPS);
	await page.getByRole("list", { name: "Clips" }).getByRole("listitem").nth(CLIPS.length - 1).waitFor({ timeout: 60000 });
	const build = page.getByRole("button", { name: /Build my draft/ });
	assert(await build.isDisabled(), "Build my draft should wait for a transcript");
	await page.getByRole("button", { name: /Record voiceover/ }).click();
	await page.getByRole("button", { name: "Stop recording" }).waitFor();
	await page.waitForTimeout(VOICE_SECONDS * 1000);
	await page.getByRole("button", { name: "Stop recording" }).click();
	await page.getByTestId("transcript").waitFor({ timeout: 5 * 60 * 1000 });

	// Part A: real server.
	const analyzeRequests = [];
	page.on("request", (request) => {
		if (request.url().endsWith("/api/ai/analyze-clip")) analyzeRequests.push(request.postDataJSON());
	});
	const statuses = [];
	page.on("response", (response) => {
		if (response.url().includes("/api/ai/")) statuses.push(`${response.request().method()} ${new URL(response.url()).pathname} ${response.status()}`);
	});

	await build.click();
	await page.getByLabel("Passcode for the AI draft").waitFor();
	await shot("1-passcode");
	await page.getByLabel("Passcode for the AI draft").fill("wrong-passcode");
	await page.getByRole("button", { name: "Unlock" }).click();
	await page.getByText("That passcode isn't right.").waitFor();
	await page.getByLabel("Passcode for the AI draft").fill(PASSCODE);
	await page.getByRole("button", { name: "Unlock" }).click();
	await page.getByRole("button", { name: "Build a simple draft instead" }).waitFor({ timeout: 120000 });
	result.notConfiguredMessage = await page.getByText(/isn't set up|API key/).first().innerText().catch(() => null);
	result.realServerResponses = statuses.slice();

	const cookies = await context.cookies();
	const gate = cookies.find((c) => c.name === "daily_cut_ai");
	assert(gate?.httpOnly, "the gate cookie should be httpOnly");
	assert(gate.path === "/api/ai", `gate cookie path is ${gate?.path}`);
	assert(gate.value !== PASSCODE, "the cookie must not hold the passcode");
	result.cookie = { httpOnly: gate.httpOnly, sameSite: gate.sameSite, path: gate.path };

	assert(analyzeRequests.length >= 1, "no clip analysis request was sent");
	result.frames = analyzeRequests.map((body) => ({
		durationSec: body.durationSec,
		count: body.frames.length,
		times: body.frames.map((f) => f.timeSec),
		firstFrame: jpegSize(body.frames[0].jpegBase64),
		kb: Math.round(body.frames.reduce((n, f) => n + f.jpegBase64.length * 0.75, 0) / 1024),
	}));
	for (const f of result.frames) {
		assert(f.firstFrame && Math.max(f.firstFrame.width, f.firstFrame.height) <= 768, `frame too big: ${JSON.stringify(f.firstFrame)}`);
	}

	await page.getByRole("button", { name: "Build a simple draft instead" }).click();
	await page.getByTestId("draft").waitFor();
	result.simpleDraft = await page.getByTestId("draft-summary").innerText();
	assert(/Simple draft/.test(result.simpleDraft), result.simpleDraft);
	await shot("2-simple");

	// Part B: the AI path, with both routes mocked in the browser.
	let analyzeCalls = 0;
	let planCalls = 0;
	await page.route("**/api/ai/session", (route) =>
		route.fulfill({ json: { configured: true, unlocked: true } }),
	);
	await page.route("**/api/ai/analyze-clip", async (route) => {
		analyzeCalls++;
		const body = route.request().postDataJSON();
		const usage = { step: "clip-analysis", model: "claude-opus-5-5", servedBy: "claude-opus-5-5", inputTokens: 9000, outputTokens: 600, cacheReadTokens: 700, cacheWriteTokens: 0, costUsd: 0.04814, ms: 4000, stopReason: "end_turn", at: new Date().toISOString() };
		await route.fulfill({
			json: {
				description: {
					clipId: body.clipId, durationSec: body.durationSec, promptVersion: "clip-analyst.v1",
					summary: `Mock clip ${analyzeCalls}`, setting: "desk", activity: "working", visibleText: [], tags: ["work"], mood: null,
					segments: [{ startSec: 0, endSec: body.durationSec, description: "whole clip", usability: "good", flags: { faceVisible: false, shaky: false, dark: false, blurry: false, static: false } }],
					confidence: "high",
				},
				usage,
			},
		});
	});
	await page.route("**/api/ai/plan-edit", async (route) => {
		planCalls++;
		const { transcript, catalog } = route.request().postDataJSON();
		const third = transcript.durationSec / catalog.length;
		const shots = catalog.map((clip, i) => {
			const length = Math.min(third, clip.durationSec);
			return { vStartSec: i * third, vEndSec: i * third + length, clipId: clip.clipId, sourceInSec: 0, sourceOutSec: length, matchType: "literal", reason: `Mock reason ${i + 1}` };
		});
		await route.fulfill({
			json: {
				plan: { title: "Mock day title", shots, overlays: [], promptVersion: "edit-director.v1", origin: "model", attempts: 1, repairs: [], rejectedBecause: [] },
				usage: [{ step: "edit-planning", model: "claude-opus-5-5", servedBy: "claude-opus-5-5", inputTokens: 6000, outputTokens: 3000, cacheReadTokens: 900, cacheWriteTokens: 0, costUsd: 0.08418, ms: 30000, stopReason: "end_turn", at: new Date().toISOString() }],
			},
		});
	});

	await page.getByRole("button", { name: /Rebuild my draft/ }).click();
	await page.getByText("Mock day title").waitFor({ timeout: 120000 });
	result.aiDraft = await page.getByTestId("draft-summary").innerText();
	assert(/AI draft/.test(result.aiDraft), result.aiDraft);
	assert(analyzeCalls === CLIPS.length, `expected ${CLIPS.length} analyses, got ${analyzeCalls}`);
	await page.getByTestId("ai-cost").locator("summary").click();
	result.costPanel = await page.getByTestId("ai-cost").innerText();
	await shot("3-ai");

	await page.getByRole("button", { name: /Rebuild my draft/ }).click();
	await page.waitForFunction(() => !document.querySelector("[data-testid=draft-progress]"), null, { timeout: 60000 });
	await page.getByTestId("draft").waitFor();
	result.rebuild = { analyzeCalls, planCalls };
	assert(analyzeCalls === CLIPS.length, `rebuild re-analysed clips (${analyzeCalls} calls)`);
	assert(planCalls === 2, `expected 2 plan calls, got ${planCalls}`);

	await page.reload({ waitUntil: "networkidle" });
	await page.getByTestId("draft").waitFor({ timeout: 30000 });
	result.persisted = await page.getByTestId("draft-summary").innerText();

	result.browserErrors = errors.filter((e) => !/401|503|Failed to load resource/.test(e));
	await browser.close();
	console.log(JSON.stringify(result, null, 2));
	assert(result.browserErrors.length === 0, "browser errors");
})().catch((error) => {
	console.error(error);
	process.exit(1);
});
