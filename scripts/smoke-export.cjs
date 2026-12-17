// Phase 0 smoke test: create a project, import a clip, add it to the
// timeline, export an MP4. Needs Playwright (`require('playwright')`) and a
// running app.
//
// Make a test clip:
//   ffmpeg -f lavfi -i "testsrc2=size=1080x1920:rate=30:duration=4" \
//     -f lavfi -i "sine=frequency=440:duration=4" -c:v libx264 \
//     -pix_fmt yuv420p -c:a aac -shortest clip1.mp4
// Run:
//   node scripts/smoke-export.cjs http://localhost:3000 clip1.mp4 out.mp4
const { chromium } = require('playwright');
const BASE = process.argv[2];
const CLIP = process.argv[3];
const OUT = process.argv[4];
const path = require('node:path');
(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 300)); });
  const step = async (name) => { await page.screenshot({ path: path.join(path.dirname(OUT), `${name}.png`) }); console.log('step', name, page.url()); };
  try {
    await page.goto(BASE + '/projects', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'New project' }).first().click();
    await page.waitForURL(/\/editor\//, { timeout: 30000 });
    await page.waitForTimeout(3000);
    await step('1-editor');
    // Dismiss any dialog (e.g. storage persistence) without granting anything
    for (const label of ['Not now', 'Maybe later', 'Skip', 'Close']) {
      const b = page.getByRole('button', { name: label });
      if (await b.count()) { await b.first().click().catch(() => {}); }
    }
    await page.locator('input[type="file"]').first().setInputFiles(CLIP);
    await page.waitForTimeout(4000);
    await step('2-imported');
    // The filename also appears in an "added" toast, so pick the label
    // inside the media panel on the left.
    await page.getByText(path.basename(CLIP)).first().waitFor({ timeout: 20000 });
    let label = null;
    for (const m of await page.getByText(path.basename(CLIP)).all()) {
      const bb = await m.boundingBox();
      if (bb && bb.width > 1 && bb.x < 400) { label = bb; break; }
    }
    if (!label) throw new Error('imported clip not shown in media panel');
    // The thumbnail sits directly above the filename label; its "+" button
    // appears on hover.
    await page.mouse.move(label.x + 40, label.y - 30);
    await page.waitForTimeout(500);
    const box = { x: label.x - 10, y: label.y - 90, w: 140, h: 90 };
    const buttons = await page.locator('button').all();
    let clicked = false;
    for (const b of buttons) {
      const bb = await b.boundingBox();
      if (bb && bb.x >= box.x && bb.x <= box.x + box.w && bb.y >= box.y && bb.y <= box.y + box.h) {
        await b.click({ force: true }); clicked = true; break;
      }
    }
    if (!clicked) throw new Error('plus button not found near thumbnail');
    await page.waitForTimeout(2000);
    await step('3-on-timeline');
    await page.getByRole('button', { name: /^Export$/ }).first().click();
    await page.waitForTimeout(1000);
    await step('4-export-dialog');
    const downloadPromise = page.waitForEvent('download', { timeout: 180000 });
    await page.getByRole('button', { name: /^Export$/ }).last().click();
    const download = await downloadPromise;
    await download.saveAs(OUT);
    console.log('downloaded', download.suggestedFilename());
    await step('5-exported');
  } catch (e) {
    console.log('FAILED:', e.message.split('\n')[0]);
    await step('failure');
    process.exitCode = 1;
  }
  console.log(errors.length ? 'browser errors:\n' + errors.join('\n') : 'no browser errors');
  if (errors.length) process.exitCode = 1;
  await browser.close();
})();
