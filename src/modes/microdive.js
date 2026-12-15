import { clearCanvas, drawChar } from '../core/draw.js';
import { pointer } from '../core/pointer.js';
import { registerMode } from '../core/registry.js';
import { state } from '../core/state.js';
import { resize } from '../core/canvas.js';
import { CB, CN, INSIDE, newJob, buildSome, finish } from './microdive-core.js';

// microdive: the fractaldive Mandelbrot dive on a much finer grid. The font is as small as a
// glyph can get and still be a glyph (a 6 x 12 device-pixel cell on a phone), so the picture
// has about four times the cells and reads almost like an image, yet every dot of it is a
// character picked from a density ramp and coloured by escape time. No shader, no image.
//
// How it holds 60 fps with that many cells:
//  - The fractal is never iterated on the main thread. A worker (microdive.worker.js) builds
//    "tiles": sample buffers one octave ahead of the camera, a bit more than one sample per
//    cell, and hands each back as one packed Uint32 per sample (escape time + slope).
//  - A frame only reprojects the newest tile (and the one before it at the edges) onto the
//    grid: one array read per cell, nearest sample, no arithmetic on the fractal at all.
//  - The shading (rank of the escape time in the view, contour band, palette, lighting) is
//    tabulated: 1024 escape-time steps x 8 light levels -> a packed glyph + colour. A quarter
//    of the table is refreshed each frame, so a cell costs a dot product and two lookups.
// If the dive outruns the worker the zoom eases off until the next tile lands.
//
// Dives, targets, steering and the dissolve between dives are fractaldive's: drag steers, a
// tap dives at that point, pinch / wheel sets the speed.

var MODE = 'microdive';
var TAU = Math.PI * 2;
var GLYPH_PX = 9;          // font size in device pixels: the smallest that still reads as letters
var FONT_MIN = 3, FONT_MAX = 6.5;   // CSS px
var WEIGHT = 0.13;
// light -> heavy. Past the punctuation it is all full-height glyphs: at this size the short
// lowercase letters leave most of the cell empty and the rows read as stripes.
var RAMP = ',:;!i|l1tfj][}{I7JLTYVXZCUO0Q8#%&B@$';
var NR = RAMP.length;
var MARGIN = 1.2;          // tile covers this much more than the view it is built for
var QUAL = 1.0;            // samples per cell when a tile is about to be replaced
var WIDE = 1.6;            // a dive's first tile is this much wider still: the camera pans a long way early on
var BASE_RATE = 0.5;       // octaves per second
var ROT_RATE = 0.02;       // rad per second
var PAL_N = 1024;
var LE = 1024, LL = 8;     // shading table: escape-time steps (4 per histogram bin) x light levels

// [re, im, view half-height at which the dive ends]: centres of small copies of the set that
// sit out on the filaments (dendrites, the antenna, spiral arms), so the dive never has to
// cross a big lake to reach them
var DIVES = [
  [-0.10385819284746897, 0.958446274042724, 2.5e-10],
  [-1.5452019701204966, 1.7797814959401164e-06, 6e-11],
  [-1.7842680663538995, 1.7231230791021696e-07, 9e-12],
  [-0.5592826383703904, 0.6438958882195164, 3.5e-9],
  [-0.16654147454165014, 1.040549110799344, 4e-8],
  [-0.10387887361022537, 0.9584222003077816, 4e-9]
];

var G = null;      // grid: w, h, cw, ch, asp, hash
var S = null;      // sim: cur scene, old scene (dissolving out), next scene (being prepared)
var speed = 1, pinch0 = 0, pinchS0 = 1, pinchUntil = 0, listening = false;
var dragging = false, lastPX = 0, lastPY = 0;
var PAL = new Uint8Array(PAL_N * 3);
var stat = { frame: 0, paint: 0, worst: 0, holds: 0, dives: 0, tiles: 0, tileMs: 0, n: 0, t0: 0, last: 0, slow: 0, gap: 0 };

function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }

// ---- tiles ---------------------------------------------------------------------------
// A tile is asked for here and built elsewhere: in the worker, or, if there is none, a few
// milliseconds per frame on this thread.
var worker = null, pending = {}, tileId = 1;

function onWorkerMessage(e) {
  var r = e.data;
  if (r && r.t === 'done') landTile(r);
}

function startWorker() {
  if (worker) return;
  try {
    worker = new Worker(new URL('./microdive.worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = onWorkerMessage;
    worker.onerror = function () { stopWorker(); };      // pending tiles fall back to this thread
  } catch (err) { worker = null; }
}

function stopWorker() {
  if (worker) { worker.onmessage = null; worker.onerror = null; worker.terminate(); worker = null; }
}

function landTile(r) {
  var T = pending[r.id];
  if (!T) return;                 // dropped while it was being built
  delete pending[r.id];
  T.buf = r.buf; T.cdf = r.cdf; T.p98 = r.p98; T.inside = r.inside; T.near = r.near; T.spread = r.spread;
  T.bestX = r.bestX; T.bestY = r.bestY; T.job = null; T.done = true;
  stat.tiles++; stat.tileMs = r.ms;
}

function newTile(cx, cy, h, rot, maxIter, front) {
  var bw = Math.ceil(2 * MARGIN * QUAL * G.w), bh = Math.ceil(2 * MARGIN * QUAL * G.h);
  var T = {
    id: tileId++, cx: cx, cy: cy, h: h, ax: h * G.asp, rot: rot, c: Math.cos(rot), s: Math.sin(rot),
    bw: bw, bh: bh, maxIter: maxIter, done: false, anchor: false, buf: null, cdf: null, job: null,
    p98: 0, inside: 0, near: 0, spread: 0, bestX: cx, bestY: cy
  };
  T.spec = { id: T.id, cx: cx, cy: cy, h: h, ax: T.ax, rot: rot, bw: bw, bh: bh, maxIter: maxIter, gs: 1.5 * QUAL };
  pending[T.id] = T;
  if (worker) worker.postMessage({ t: 'job', spec: T.spec, front: !!front });
  return T;
}

function dropTile(T) {
  if (!T || T.done || !pending[T.id]) return;
  delete pending[T.id];
  if (worker) worker.postMessage({ t: 'cancel', id: T.id });
}

function dropAll() {
  for (var id in pending) dropTile(pending[id]);
  pending = {};
}

// no worker: build the oldest pending tile here, until the clock passes `until`
function buildHere(until) {
  for (var id in pending) {
    var T = pending[id];
    if (!T.job) T.job = newJob(T.spec);
    if (buildSome(T.job, until)) landTile(finish(T.job));
    if (performance.now() > until) return;
  }
}

// ---- scenes --------------------------------------------------------------------------
function newScene(k) {
  var portrait = G.asp < 1;
  var s0 = portrait ? Math.max(1.5, 1.3 / G.asp) : Math.max(1.3, 1.5 / G.asp);
  var d = DIVES[k % DIVES.length];
  var sc = {
    cx: -0.7, cy: 0, s: s0, s0: s0, rot: portrait ? Math.PI / 2 : 0,
    tx: d[0], ty: d[1], A: null, P: null, B: null, age: 0, bored: 0, autoAt: 0, steered: false, bottom: 0, dive: k, cdf: null, end: d[2],
    lut: new Uint32Array(LE * LL), lutAge: 0
  };
  sc.B = newTile(sc.cx, sc.cy, s0 * MARGIN * WIDE, sc.rot, 200, true);
  sc.B.anchor = true;
  return sc;
}

function dropScene(sc) { if (sc) { dropTile(sc.B); sc.B = null; } }

function hMin(T) { return 1.0e-14 * T.bh; }   // below this the samples are a few ulps apart

function nextDive() {
  if (S.next) return;
  var k;
  do { k = (Math.random() * DIVES.length) | 0; } while (k === S.cur.dive);
  S.next = newScene(k);
  stat.dives++;
}

function iterCap(A) { return clamp(Math.round(A.p98 * 1.7 + 260), 260, 4000); }

function startAhead(sc) {
  var A = sc.A, h = A.h / 2;
  if (h < hMin(A)) return;
  sc.B = newTile(sc.tx, sc.ty, h, sc.rot + ROT_RATE * 2, iterCap(A));
}

function startAnchor(sc) {
  var A = sc.A;
  var h = Math.max(sc.s * MARGIN * 0.85, hMin(A));
  dropTile(sc.B);
  sc.B = newTile(sc.cx, sc.cy, h, sc.rot + ROT_RATE, iterCap(A));
  sc.B.anchor = true;
}

// how far the view pokes out of a tile, in view half-heights (<= 0: fully covered, rotation aside)
function uncovered(sc, T) {
  var dx = sc.cx - T.cx, dy = sc.cy - T.cy;
  var u = Math.abs(dx * T.c + dy * T.s), v = Math.abs(-dx * T.s + dy * T.c);
  var ex = u + sc.s * G.asp - T.ax, ey = v + sc.s - T.h;
  return Math.max(ex, ey) / sc.s;
}

function swapIn(sc) {
  sc.P = sc.A; sc.A = sc.B; sc.B = null;
  if (!sc.cdf) sc.cdf = new Float32Array(sc.A.cdf);
  // nothing to look at: a lake filling the view (the small copy the dive was heading for has
  // arrived), or every sample escaping at the same time
  sc.bored = ((sc.A.inside > 0.6 && sc.s < 1e-3) || sc.A.spread < 0.12) ? sc.bored + 1 : 0;
  if (sc.steered && S.time > sc.autoAt) { sc.tx = sc.A.bestX; sc.ty = sc.A.bestY; }
}

function stepScene(sc, dt) {
  var A = sc.A, B = sc.B;
  if (!A) return;
  sc.age += dt;
  sc.rot += ROT_RATE * dt;
  var ck = 1 - Math.exp(-2.2 * dt), cdf = sc.cdf, ac = A.cdf;
  for (var q = 0; q < CN + 2; q++) cdf[q] += (ac[q] - cdf[q]) * ck;
  // the dive
  var rate = BASE_RATE * speed * clamp(sc.age / 2, 0, 1);
  var floor = A.h / (2 * MARGIN) / 1.5, hold = 1;
  if (!(B && B.done)) hold = clamp((sc.s / floor - 1) / 0.3, 0, 1);
  if (hold < 0.5) stat.holds++;
  sc.s *= Math.pow(2, -rate * hold * dt);
  // the camera eases onto the target
  var k = 1 - Math.exp(-1.3 * dt);
  sc.cx += (sc.tx - sc.cx) * k; sc.cy += (sc.ty - sc.cy) * k;
  // tiles
  if (B && B.done && (B.anchor || sc.s <= B.h / MARGIN)) { swapIn(sc); A = sc.A; B = null; }
  if (!B) {
    // off the newest tile's edge: the one before it (twice the area) fills in; a fresh tile
    // around the camera only when that one does not reach either, or the view is far too wide
    var out = uncovered(sc, A) > 0.25 && !(sc.P && uncovered(sc, sc.P) <= 0.02);
    if (!pointer.down && (out || sc.s > A.h / MARGIN * 1.2 * WIDE)) startAnchor(sc);
    else startAhead(sc);
    B = sc.B;
  } else if (!B.done && !pointer.down && uncovered(sc, A) > 0.25 && uncovered(sc, B) > 0.6 && !(sc.P && uncovered(sc, sc.P) <= 0.02)) {
    startAnchor(sc);      // the tile under way is somewhere the camera no longer is
  }
  // the bottom: no deeper tile can be built, or there is nothing left to look at
  if (!sc.B && sc.s <= floor * 1.35) { sc.bottom += dt; if (sc.bottom > 0.4) nextDive(); }
  else if (!sc.steered && sc.s < sc.end) nextDive();
  else if (sc.bored >= 3 && S.time > sc.autoAt && sc.age > 12) nextDive();
}

// ---- painting ------------------------------------------------------------------------
function buildPalette(t) {
  var p0 = t * 0.021, a = 0.13 + 0.07 * Math.sin(t * 0.043), w = 0.5 + 0.5 * Math.sin(t * 0.031 + 1);
  for (var i = 0; i < PAL_N; i++) {
    var x = i / PAL_N;
    var r = 0.5 + 0.5 * Math.cos(TAU * (x + p0));
    var g = 0.5 + 0.5 * Math.cos(TAU * (x + p0 + a));
    var b = 0.5 + 0.5 * Math.cos(TAU * (x + p0 + 2 * a + 0.1 * w));
    // a second, slower band keeps neighbouring contours from sharing a hue
    var k = 0.8 + 0.2 * Math.cos(TAU * (x * 3 + 0.3));
    PAL[i * 3] = 255 * (0.3 + 0.7 * r * k); PAL[i * 3 + 1] = 255 * (0.3 + 0.7 * g * k); PAL[i * 3 + 2] = 255 * (0.36 + 0.64 * b);
  }
}

// The shading table of a scene: for an escape time (LE steps) and a light level (LL steps,
// 0 in shadow .. facing the light) the glyph and the colour, packed [glyph:8 | r:8 | g:8 | b:8].
// The escape times in view are rank-equalised by the scene's running histogram, so every frame
// uses the whole ramp and the whole palette. Entries q with q % step === phase are rebuilt.
function buildLut(sc, shift, step, phase) {
  var cdf = sc.cdf, L = sc.lut, pal = PAL, top = NR - 0.01;
  for (var q = phase; q < LE; q += step) {
    var ei = q >> 2, rk;
    if (ei >= CN) rk = 1; else { rk = cdf[ei]; rk += (cdf[ei + 1] - rk) * ((q & 3) * 0.25); }      // 0 fast escape .. 1 on the set
    var band = rk * 9 - shift * 6; band -= Math.floor(band); band = band < 0.5 ? band * 2 : 2 - band * 2;
    var rk2 = rk * rk;
    // the slowest escapes (the set's own filaments) burn towards white
    var wh = rk > 0.86 ? (rk - 0.86) / 0.14 : 0; wh = wh * wh * 0.8;
    var p = ((((rk * 1.25 + shift) * PAL_N) | 0) & (PAL_N - 1)) * 3, pr = pal[p], pg = pal[p + 1], pb = pal[p + 2];
    // heavy letters for the slow escapes and the lit side of the ridges, punctuation for the fast ones
    var g0 = 0.01 + 0.7 * rk2 * rk + 0.1 * band, g1 = 0.05 + 0.16 * rk;
    var k0 = (0.4 + 0.1 * band + 0.5 * rk2) * (1 - wh), k1 = 0.26 * (1 - wh), o = q * LL;
    for (var l = 0; l < LL; l++) {
      var lit = (l + 0.5) / LL, gw = g0 + lit * g1, kq = k0 + lit * k1, wq = 255 * wh * (0.6 + 0.4 * lit);
      var r = pr * kq + wq, g = pg * kq + wq * 0.97, b = pb * kq + wq * 0.9;
      L[o + l] = ((((gw > 1 ? 1 : gw) * top) | 0) << 24 | (r > 255 ? 255 : r | 0) << 16 | (g > 255 ? 255 : g | 0) << 8 | (b > 255 ? 255 : b | 0)) >>> 0;
    }
  }
}

// cell (i, j) -> sample index in tile T (nearest): f = o + i * di + j * dj
function mapTile(sc, T, M) {
  var k = 2 * sc.s / (G.h * G.ch), cv = Math.cos(sc.rot), sv = Math.sin(sc.rot);
  var dcx = sc.cx - T.cx, dcy = sc.cy - T.cy;
  function at(i, j, out) {
    var lu = (i + 0.5 - G.w / 2) * G.cw * k, lv = (j + 0.5 - G.h / 2) * G.ch * k;
    var ox = dcx + lu * cv - lv * sv, oy = dcy + lu * sv + lv * cv;
    out[0] = ((ox * T.c + oy * T.s) / T.ax + 1) * T.bw / 2;
    out[1] = ((-ox * T.s + oy * T.c) / T.h + 1) * T.bh / 2;
  }
  var o = [0, 0], a = [0, 0], b = [0, 0];
  at(0, 0, o); at(1, 0, a); at(0, 1, b);
  M.ox = o[0]; M.oy = o[1]; M.ix = a[0] - o[0]; M.iy = a[1] - o[1]; M.jx = b[0] - o[0]; M.jy = b[1] - o[1];
  // the light, turned into the tile's frame, scaled so 0.5 * LL + slope . light is the light level
  var la = S.time * 0.11 + 2.2 + sc.rot - T.rot;
  M.lx = Math.cos(la) * 0.5 / 511.5 * LL; M.ly = Math.sin(la) * 0.5 / 511.5 * LL;
}

var MA = {}, MP = {};
var CH = [];
for (var ci = 0; ci < NR; ci++) CH[ci] = RAMP[ci];

function paintBlank(lo, hi) {
  var W = G.w, H = G.h, hash = G.hash;
  for (var j = 0; j < H; j++) {
    for (var i = (j & 1); i < W; i += 2) {
      var hv = hash[j * W + i];
      if (hv >= lo && hv < hi) drawChar('.', i, j, 50, 58, 92, 1);
    }
  }
}

// is cell (i, j) inside the tile mapped by M, with half a sample to spare?
function inTile(M, T, i, j) {
  var fi = M.ox + i * M.ix + j * M.jx, fj = M.oy + i * M.iy + j * M.jy;
  return fi >= 0.5 && fj >= 0.5 && fi < T.bw - 0.5 && fj < T.bh - 0.5;
}

// a lake cell (inside the set): rings woven from how close the orbit came to zero
function lake(v, i, j, shift) {
  var t = (v & 0xFFFFF) * (1 / 2048) - 1;
  var u = t * 0.9 + shift * 4; u -= Math.floor(u); u = u < 0.5 ? u * 2 : 2 - u * 2;
  var p = ((((t * 0.045 + shift + 0.45) * PAL_N) | 0) & (PAL_N - 1)) * 3, kq = 0.34 + 0.42 * u;
  drawChar(CH[(NR - 20 + u * 15) | 0], i, j, (14 + PAL[p] * kq) | 0, (12 + PAL[p + 1] * kq) | 0, (26 + PAL[p + 2] * kq) | 0, 1);
}

// the usual frame: every cell drawn, all of them inside the newest tile
function paintWhole(sc, shift) {
  var A = sc.A, W = G.w, H = G.h, L = sc.lut, buf = A.buf, bw = A.bw, ix = MA.ix, iy = MA.iy, lx = MA.lx, ly = MA.ly, half = LL * 0.5;
  var v, w;
  for (var j = 0; j < H; j++) {
    var fi = MA.ox + j * MA.jx, fj = MA.oy + j * MA.jy;
    for (var i = 0; i < W; i++, fi += ix, fj += iy) {
      v = buf[(fj | 0) * bw + (fi | 0)];
      if (v >= 0xFFF00000) { lake(v, i, j, shift); continue; }
      w = L[((v >>> 22) << 3) | ((half + ((v << 12) >> 22) * lx + ((v << 22) >> 22) * ly) | 0)];
      drawChar(CH[w >>> 24], i, j, (w >>> 16) & 255, (w >>> 8) & 255, w & 255, 1);
    }
  }
}

// draw the cells of scene sc whose dissolve hash lies in [lo, hi)
function paint(sc, lo, hi) {
  var A = sc.A;
  if (!A) { paintBlank(lo, hi); return; }
  var P = sc.P, W = G.w, H = G.h, hash = G.hash, L = sc.lut;
  mapTile(sc, A, MA); if (P) mapTile(sc, P, MP);
  var shift = S.time * 0.035 + sc.dive * 0.37;
  // a quarter of the shading table per frame (all of it the first time): it drifts slowly
  if (sc.lutAge++ === 0) buildLut(sc, shift, 1, 0); else buildLut(sc, shift, 4, sc.lutAge & 3);
  if (lo <= 0 && hi >= 1 && inTile(MA, A, 0, 0) && inTile(MA, A, W - 1, 0) && inTile(MA, A, 0, H - 1) && inTile(MA, A, W - 1, H - 1)) { paintWhole(sc, shift); return; }
  var abuf = A.buf, abw = A.bw, abh = A.bh, aix = MA.ix, aiy = MA.iy, alx = MA.lx, aly = MA.ly;
  var pbuf = P ? P.buf : null, pbw = P ? P.bw : 0, pbh = P ? P.bh : 0;
  var all = lo <= 0 && hi >= 1, half = LL * 0.5, v, w, lx, ly;
  for (var j = 0; j < H; j++) {
    var fi = MA.ox + j * MA.jx, fj = MA.oy + j * MA.jy, row = j * W;
    for (var i = 0; i < W; i++, fi += aix, fj += aiy) {
      if (!all) { var hv = hash[row + i]; if (hv < lo || hv >= hi) continue; }
      if (fi >= 0 && fj >= 0 && fi < abw && fj < abh) { v = abuf[(fj | 0) * abw + (fi | 0)]; lx = alx; ly = aly; }
      else {
        var gi = P ? MP.ox + i * MP.ix + j * MP.jx : -1, gj = P ? MP.oy + i * MP.iy + j * MP.jy : -1;
        if (gi >= 0 && gj >= 0 && gi < pbw && gj < pbh) { v = pbuf[(gj | 0) * pbw + (gi | 0)]; lx = MP.lx; ly = MP.ly; }
        else {
          // not computed yet (a fast steer): faint dots until the next tile lands
          if ((i + j) & 1) drawChar('.', i, j, 50, 58, 92, 1);
          continue;
        }
      }
      if (v >= 0xFFF00000) { lake(v, i, j, shift); continue; }
      w = L[((v >>> 22) << 3) | ((half + ((v << 12) >> 22) * lx + ((v << 22) >> 22) * ly) | 0)];
      drawChar(CH[w >>> 24], i, j, (w >>> 16) & 255, (w >>> 8) & 255, w & 255, 1);
    }
  }
}

// ---- input ---------------------------------------------------------------------------
function onWheel(e) {
  if (state.currentMode !== MODE) return;
  e.preventDefault();
  speed = clamp(speed * Math.exp(-e.deltaY * 0.0015), 0.12, 4);
}
function touchDist(e) { return Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY); }
function onTouchStart(e) {
  if (state.currentMode !== MODE || e.touches.length < 2) return;
  pinch0 = touchDist(e); pinchS0 = speed; pinchUntil = state.time + 0.5;
}
function onTouchMove(e) {
  if (state.currentMode !== MODE || e.touches.length < 2 || pinch0 <= 0) return;
  speed = clamp(pinchS0 * Math.pow(touchDist(e) / pinch0, 1.6), 0.12, 4);
  pinchUntil = state.time + 0.5;
}
function onTouchEnd(e) {
  if (e.touches.length < 2) { if (pinch0 > 0) pinchUntil = state.time + 0.5; pinch0 = 0; }
}
function listen(on) {
  var cv = state.canvas;
  if (!cv || on === listening) return;
  var f = on ? 'addEventListener' : 'removeEventListener';
  cv[f]('wheel', onWheel, on ? { passive: false } : undefined);
  cv[f]('touchstart', onTouchStart, on ? { passive: true } : undefined);
  cv[f]('touchmove', onTouchMove, on ? { passive: true } : undefined);
  cv[f]('touchend', onTouchEnd);
  listening = on;
}

// screen px (relative to the grid's top-left) -> a world offset from the view centre
function toWorld(sc, px, py, out) {
  var k = 2 * sc.s / (G.h * G.ch), cv = Math.cos(sc.rot), sv = Math.sin(sc.rot);
  var lu = px * k, lv = py * k;
  out[0] = lu * cv - lv * sv; out[1] = lu * sv + lv * cv;
}
var _w = [0, 0];

function input() {
  var sc = S.cur;
  if (state.currentMode !== MODE) return;
  var free = pinch0 <= 0 && state.time > pinchUntil;
  if (pointer.clicked) {
    pointer.clicked = false;
    if (free && sc.A) {
      toWorld(sc, pointer.x - G.w * G.cw / 2, pointer.y - state.NAV_H - G.h * G.ch / 2, _w);
      sc.tx = sc.cx + _w[0]; sc.ty = sc.cy + _w[1];
      sc.autoAt = S.time + 7; sc.steered = true;
    }
  }
  if (pointer.down && free && sc.A) {
    if (dragging) {
      var dx = pointer.x - lastPX, dy = pointer.y - lastPY;
      if (dx || dy) {
        toWorld(sc, dx, dy, _w);
        sc.cx -= _w[0]; sc.cy -= _w[1]; sc.tx = sc.cx; sc.ty = sc.cy;
        sc.autoAt = S.time + 7; sc.steered = true;
      }
    }
    dragging = true; lastPX = pointer.x; lastPY = pointer.y;
  } else dragging = false;
}

// ---- mode lifecycle ------------------------------------------------------------------
// The font: GLYPH_PX device pixels tall whatever the screen, so 3 CSS px on a 3x phone.
function fontScale() {
  var base = Math.max(10, Math.min(16, window.innerWidth / 70));      // canvas.js's default size
  // (window.__microdivePx: a test harness pins the CSS size, to get a phone's grid at 1x)
  return (window.__microdivePx || clamp(GLYPH_PX / (state.dpr || 1), FONT_MIN, FONT_MAX)) / base;
}

function buildGrid() {
  var W = state.COLS, H = state.ROWS, n = W * H, hash = new Float32Array(n);
  for (var i = 0; i < n; i++) {
    var x = i % W, y = (i / W) | 0;
    var h = Math.imul(x ^ Math.imul(y, 0x27d4eb2d), 0x85ebca6b); h ^= h >>> 15; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 13;
    hash[i] = (h >>> 0) / 4294967296;
  }
  return { w: W, h: H, cw: state.CHAR_W, ch: state.CHAR_H, asp: (W * state.CHAR_W) / (H * state.CHAR_H), hash: hash };
}

function initMicrodive() {
  state.GLYPH_WEIGHT = WEIGHT;
  state.FONT_MIN = FONT_MIN;
  var k = fontScale();
  if (state.FONT_SCALE !== k) { state.FONT_SCALE = k; resize(); }
  G = buildGrid();
  dropAll();
  startWorker();
  // the first dive dissolves in over a blank scene as soon as its first tile lands
  S = { cur: { A: null, B: null, dive: -1, s: 1, s0: 1, cx: 0, cy: 0 }, old: null, next: null, fade: 1, time: 0, lastT: state.time };
  S.next = newScene((Math.random() * DIVES.length) | 0);
  dragging = false; pinch0 = 0;
  stat.n = 0; stat.worst = 0; stat.slow = 0; stat.last = 0;
  listen(true);
  // test hook (screenshot harness): stats; reset() restarts the fps count; dive(k) starts dive
  // k; run(sec) fast-forwards the dive without painting (tiles built on this thread)
  window.__microdive = function () {
    var c = S && S.cur, now = performance.now();
    return c && {
      cols: G.w, rows: G.h, cells: G.w * G.h, font: state.FONT_SIZE, cw: G.cw, ch: G.ch, worker: !!worker,
      depth: +Math.log2(c.s0 / c.s).toFixed(2), s: c.s, cx: c.cx, cy: c.cy, speed: speed, dive: c.dive, bored: c.bored,
      maxIter: c.A ? c.A.maxIter : 0, inside: c.A ? +c.A.inside.toFixed(3) : 0, spread: c.A ? +c.A.spread.toFixed(2) : 0,
      samples: c.A ? c.A.bw * c.A.bh : 0, building: !!(c.B && !c.B.done), tileMs: +stat.tileMs.toFixed(1),
      frameMs: +stat.frame.toFixed(2), paintMs: +stat.paint.toFixed(2), worstMs: +stat.worst.toFixed(2),
      fps: stat.n > 1 ? +((stat.n - 1) * 1000 / (stat.last - stat.t0)).toFixed(1) : 0, frames: stat.n, slowFrames: stat.slow, worstGapMs: +stat.gap.toFixed(1),
      sinceMs: +(now - stat.t0).toFixed(0), holds: stat.holds, dives: stat.dives, tiles: stat.tiles, fade: S.fade
    };
  };
  window.__microdive.reset = function () { stat.n = 0; stat.worst = 0; stat.slow = 0; stat.gap = 0; stat.holds = 0; };
  window.__microdive.dive = function (k) { dropAll(); S.cur = newScene(k); S.old = null; S.next = null; S.fade = 1; dropAllToHere(); swapIn(S.cur); };
  window.__microdive.run = function (sec) { for (var q = Math.round(sec * 60); q > 0 && S; q--) { tick(1 / 60); dropAllToHere(); } };
}

// build every pending tile on this thread, now (the fast-forward hook)
function dropAllToHere() {
  for (var id in pending) if (worker) worker.postMessage({ t: 'cancel', id: +id });
  buildHere(Infinity);
}

function cleanupMicrodive() {
  dropAll();
  stopWorker();
  state.GLYPH_WEIGHT = 0;
  state.FONT_MIN = 0;
  if (state.FONT_SCALE !== 1) { state.FONT_SCALE = 1; resize(); }
  listen(false);
  G = null; S = null; speed = 1;
  delete window.__microdive;
}

// one step of the dive
function tick(dt) {
  S.time += dt;
  stepScene(S.cur, dt);
  if (S.fade < 1) { S.fade += dt / 1.8; if (S.fade >= 1) { S.fade = 1; S.old = null; } }
  if (S.next && S.next.B.done) {
    var nx = S.next; S.next = null;
    swapIn(nx);
    dropScene(S.cur);
    S.old = S.cur; S.cur = nx; S.fade = 0;
  }
}

function renderMicrodive() {
  clearCanvas();
  if (!G || !S || G.w !== state.COLS || G.h !== state.ROWS || G.cw !== state.CHAR_W) initMicrodive();
  var t0 = performance.now();
  // frame pacing, for the test hook: frames counted, and gaps longer than a frame and a half at 60 Hz
  if (stat.n === 0) stat.t0 = t0; else { var gap = t0 - stat.last; if (gap > 25) stat.slow++; if (gap > stat.gap) stat.gap = gap; }
  stat.n++; stat.last = t0;
  var now = state.time;
  if (now < S.lastT) S.lastT = now;
  var dt = Math.min(now - S.lastT, 0.1); S.lastT = now;

  input();
  tick(dt);
  if (!worker) buildHere(performance.now() + (state.isMobile ? 4 : 6));
  var t1 = performance.now();

  if ((stat.n & 3) === 1) buildPalette(S.time);      // it turns slowly: every fourth frame will do
  if (S.old && S.fade < 1) {
    var f = S.fade * S.fade * (3 - 2 * S.fade);
    paint(S.old, f, 2);
    paint(S.cur, -1, f);
  } else paint(S.cur, -1, 2);

  var t2 = performance.now(), fr = t2 - t0;
  stat.frame += (fr - stat.frame) * 0.05; stat.paint += (t2 - t1 - stat.paint) * 0.05;
  if (fr > stat.worst) stat.worst = fr;
}

registerMode(MODE, { init: initMicrodive, render: renderMicrodive, cleanup: cleanupMicrodive });
