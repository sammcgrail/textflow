#!/usr/bin/env node
// Record a textflow mode as an og:video share clip (Sam 2026-10-23: iMessage/Slack/Discord
// previews then play the mode inline). Frame-stepped, so the clip is smooth even though
// headless Chromium renders WebGL in software at ~1 fps: requestAnimationFrame is replaced by
// a fake clock and every captured frame advances the mode by STEP 60-fps ticks.
//
//   node scripts/record-og-video.mjs <mode> [frames=450] [step=3] [outdir=/tmp/tfrec-<mode>]
//   env: VW/VH viewport, WARM warm-up ticks, TAPS="frame:xfrac:yfrac,..." canvas clicks during recording,
//        DRAG="f0:f1:px" a leftward drag spread over frames f0..f1, BASE another origin (default the live site),
//        PREP="<js>" run in the page after load and again after warm-up (pin a mode's adaptive render scale,
//        e.g. window.__silkPin=1; software GL otherwise drops it to its blurry floor)
//   then: ffmpeg -framerate 30 -i <outdir>/f%04d.png -c:v libx264 -preset slow -crf 22 \
//           -pix_fmt yuv420p -movflags +faststart static/videos/<mode>.mp4
//   and a poster: static/videos/<mode>.jpg; dims in static/videos/<mode>.json {"width","height"}.
// generate-og-pages.mjs picks the mp4 up at build time and adds og:video tags.
// Viewport 640x400 @2x = 1280x800 output: big enough cells to read on a phone.
// Needs a long warm-up (150 ticks) at 2x before GPU modes draw anything.
import { createRequire } from 'module';
import { mkdirSync, existsSync } from 'fs';
import { sandboxed } from '/root/seb/scripts/lib/sebbrowser.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const [mode, N = 450, STEP = 3, out = '/tmp/tfrec-' + mode] = process.argv.slice(2);
if (!mode) { console.error('usage: record-og-video.mjs <mode> [frames] [step] [outdir]'); process.exit(2); }
mkdirSync(out, { recursive: true });
const want = chromium.executablePath();
const bt = existsSync(want) ? chromium : { executablePath: () => '/root/.cache/ms-playwright/chromium-1255/chrome-linux-arm64/chrome' };
const browser = await chromium.launch(sandboxed(bt, { args: ['--disable-dev-shm-usage', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] }));
const page = await (await browser.newContext({ viewport: { width: +(process.env.VW||640), height: +(process.env.VH||400) }, deviceScaleFactor: 2 })).newPage();
await page.addInitScript(() => {
  let q = [], ts = 1000;
  window.requestAnimationFrame = cb => { q.push(cb); return q.length; };
  window.cancelAnimationFrame = () => {};
  window.__step = n => { for (let i = 0; i < n; i++) { ts += 1000 / 60; const c = q; q = []; c.forEach(f => f(ts)); } };
});
await page.goto((process.env.BASE || 'https://textflow.sebland.com/') + mode + '/', { waitUntil: 'networkidle' });
await page.addStyleTag({ content: 'nav,header,.nav,#nav,.fps,#fps,#version{display:none!important}' });
const prep = () => process.env.PREP ? page.evaluate(js => (0, eval)(js), process.env.PREP) : null;
await prep();
for (let i = 0; i < +(process.env.WARM||150); i++) { await page.evaluate(() => window.__step(1)); await page.waitForTimeout(50); }
await prep();
// TAPS="frame:xfrac:yfrac,...": click the canvas at those recorded frames (e.g. knight arrows)
const taps = new Map((process.env.TAPS || '').split(',').filter(Boolean).map(t => { const [f, x, y] = t.split(':'); return [+f, [+x, +y]]; }));
const vw = +(process.env.VW || 640), vh = +(process.env.VH || 400);
// DRAG="f0:f1:px": drag left by px in total between frames f0 and f1 (orbit modes), in strokes
// that stay on screen (lift and re-grab near the right edge)
const [d0, d1, dpx] = (process.env.DRAG || '').split(':').map(Number);
let dx = null;
for (let f = 0; f < +N; f++) {
  if (taps.has(f)) { const [x, y] = taps.get(f); await page.mouse.click(vw * x, vh * y); }
  if (process.env.DRAG && f >= d0 && f < d1) {
    if (dx === null) { dx = vw * 0.9; await page.mouse.move(dx, vh * 0.6); await page.mouse.down(); }
    dx -= dpx / (d1 - d0); await page.mouse.move(dx, vh * 0.6);
    if (dx < vw * 0.1 || f === d1 - 1) { await page.mouse.up(); dx = null; }
  }
  await page.evaluate(s => window.__step(s), +STEP);
  await page.screenshot({ path: `${out}/f${String(f).padStart(4, '0')}.png` });
}
await browser.close();
console.log('frames in', out);
