// Browser check for the footage analysis (auto-edit v2, stage 1).
//
// Runs analyseClip in Chromium on clips with known faults and checks that it
// tells them apart. Needs the app running and clips named after their fault:
//   node scripts/check-footage-analysis.cjs http://localhost:3000 dir/
// where dir/ holds steady.mp4, pan.mp4, shaky.mp4, blurry.mp4, dark.mp4 and
// two-scenes.mp4 (a cut from one scene to another at 3 s).
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const [BASE_URL = "http://localhost:3000", DIR = "."] = process.argv.slice(2);

function assert(condition, message) {
	if (!condition) throw new Error(`Check failed: ${message}`);
}

(async () => {
	const browser = await chromium.launch();
	const page = await browser.newPage();
	const errors = [];
	page.on("pageerror", (error) => errors.push(error.message));
	await page.goto(`${BASE_URL}/today`);
	await page.evaluate(() => localStorage.setItem("dailyCut.debug", "1"));
	await page.reload();
	await page.waitForFunction(() => window.__dailyCut?.analyseClip, null, {
		timeout: 60000,
	});

	const names = ["steady", "pan", "shaky", "blurry", "dark", "two-scenes"];
	const result = {};
	for (const name of names) {
		const base64 = fs
			.readFileSync(path.join(DIR, `${name}.mp4`))
			.toString("base64");
		result[name] = await page.evaluate(async (data) => {
			const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
			const analysis = await window.__dailyCut.analyseClip(
				new Blob([bytes], { type: "video/mp4" }),
			);
			return {
				ms: analysis.ms,
				durationSec: analysis.durationSec,
				moments: analysis.moments.map((m) => ({
					from: Number(m.startSec.toFixed(2)),
					to: Number(m.endSec.toFixed(2)),
					quality: Number(m.quality.toFixed(3)),
					motion: m.motion,
					shake: Number(m.shake.toFixed(3)),
					sharpness: Number(m.sharpness.toFixed(5)),
					brightness: Number(m.brightness.toFixed(3)),
				})),
			};
		}, base64);
	}
	result.errors = errors;
	console.log(JSON.stringify(result, null, 2));

	const q = (name) => result[name].moments[0].quality;
	assert(
		result.steady.moments.length === 1 &&
			result.steady.moments[0].motion === "still",
		"steady isn't one still moment",
	);
	assert(
		result.pan.moments.length === 1 &&
			result.pan.moments[0].motion === "moving",
		"pan isn't one moving moment",
	);
	assert(result.shaky.moments[0].motion === "shaky", "shaky isn't shaky");
	assert(q("blurry") < q("steady") * 0.8, "blur doesn't cost quality");
	assert(q("dark") < q("steady") * 0.6, "darkness doesn't cost quality");
	assert(q("shaky") < q("steady") * 0.8, "shake doesn't cost quality");
	const scenes = result["two-scenes"].moments;
	assert(
		scenes.length === 2 && Math.abs(scenes[0].to - 3) < 0.3,
		"the scene change wasn't found at 3 s",
	);
	assert(errors.length === 0, `page errors: ${errors.join("; ")}`);
	await browser.close();
})().catch((error) => {
	console.error(error);
	process.exit(1);
});
