import { clearCanvas, drawChar } from '../core/draw.js';
import { pointer } from '../core/pointer.js';
import { registerMode } from '../core/registry.js';
import { state } from '../core/state.js';
import { resize } from '../core/canvas.js';
import { CB, CN, newJob, buildSome, finish } from './microdive-core.js';

// microdive: the fractaldive Mandelbrot dive on a much finer grid. The font is as small as a
// glyph can get and still be a glyph (a 6 x 12 device-pixel cell on a phone), so the picture
// has about four times the cells and reads almost like an image, yet every dot of it is a
// character picked from a density ramp and coloured by escape time. No shader, no image.
//
// How it holds 60 fps with that many cells:
//  - The fractal is never iterated on the main thread. A worker (microdive.worker.js) builds
//    "tiles": rectangles of samples, about one per cell, each handed back as one packed
//    Uint32 per sample (escape time + slope).
//  - A frame only reprojects tiles onto the grid: one array read per cell, nearest sample, no
//    arithmetic on the fractal at all.
//  - The shading (rank of the escape time in the view, contour band, palette, lighting) is
//    tabulated: 1024 escape-time steps x 8 light levels -> a packed glyph + colour. A quarter
//    of the table is refreshed each frame, so a cell costs a dot product and two lookups.
//
// The view is always covered. Each scene keeps a small pyramid of tiles: a square base tile of
// the whole set (the camera is clamped inside it) plus the last few zoom levels. A frame draws
// the tile that fits the view best; where that one does not reach, or is too coarse, the
// others fill in, so a pan or a zoom shows what is already there at once and sharpens when
// the tile asked for the new view lands. One tile is on order at a time, aimed at where the
// camera will be when it arrives, and dropped for a new one if the camera goes elsewhere.
//
// Controls: one finger (or the mouse) drags the picture, with momentum; two fingers pinch to
// zoom in and out about the point between them, all the way back to the whole set; the wheel
// zooms about the cursor; a tap dives at that point. The autopilot dives slowly while nobody
// is touching: it yields to any input and, a few seconds after the last one, picks a stretch
// of shoreline near the middle of the view and carries on down from there. Where the user
// left it on a flat patch or in a lake it backs out until there is shoreline to aim for.

var MODE = 'microdive';
var TAU = Math.PI * 2;
var GLYPH_PX = 9;          // font size in device pixels: the smallest that still reads as letters
var FONT_MIN = 3, FONT_MAX = 6.5;   // CSS px
var WEIGHT = 0.13;
// light -> heavy. Past the punctuation it is all full-height glyphs: at this size the short
// lowercase letters leave most of the cell empty and the rows read as stripes.
var RAMP = ',:;!i|l1tfj][}{I7JLTYVXZCUO0Q8#%&B@$';
var NR = RAMP.length;
var MARGIN = 1.2;          // a tile covers this much more than the view it is built for
var MARGIN_MOVING = 1.5;   // ... and this much while the user is moving the camera
var QUAL = 1.0;            // a tile built for a view has 2 * QUAL samples per cell there, so one per cell an octave further in
var BASE_RATE = 0.3;       // autopilot dive, octaves per second
var BACK_RATE = 1.0;        // autopilot backing out of a flat patch, octaves per second
var BACK_MAX = 4;          // ... for at most this many octaves; then a fresh dive dissolves in
var ROT_RATE = 0.02;       // rad per second
var IDLE = 3;              // seconds after the last input before the autopilot takes over
var MAXT = 9;              // tiles kept per scene (the pyramid)
var COVER = 0.996;         // a view is inside a tile when its corners are within this of the edge
var D_GOOD = 1.2;          // samples per cell a tile needs to be the one drawn, if any has it; fewer at rest and a new one is built
var D_OK = 0.9;            // samples per cell below which a sharper tile is asked for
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
var listening = false;
var PAL = new Uint8Array(PAL_N * 3);
var stat = { frame: 0, paint: 0, worst: 0, holds: 0, dives: 0, tiles: 0, tileMs: 0, lat: 300, n: 0, t0: 0, last: 0, slow: 0, gap: 0, blank: 0, maxBlank: 0, minD: 9, reqs: 0, drops: 0 };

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
  T.bestX = r.bestX; T.bestY = r.bestY; T.job = null; T.spec = null; T.done = true;
  stat.tiles++; stat.tileMs = r.ms;
  if (!T.base) stat.lat += (clamp(performance.now() - T.t0, 30, 4000) - stat.lat) * 0.4;
  var sc = T.sc; T.sc = null;
  if (sc) { if (sc.B === T) sc.B = null; keepTile(sc, T); }
}

// (ax, h): half-extents; (bw, bh): samples; gs: samples per cell where it will be looked at
function newTile(sc, cx, cy, h, ax, rot, bw, bh, maxIter, gs, front) {
  var T = {
    id: tileId++, sc: sc, cx: cx, cy: cy, h: h, ax: ax, rot: rot, c: Math.cos(rot), s: Math.sin(rot),
    bw: bw, bh: bh, maxIter: maxIter, done: false, base: false, ahead: false, buf: null, cdf: null, job: null,
    p98: 0, inside: 0, near: 0, spread: 0, bestX: cx, bestY: cy, t0: performance.now()
  };
  T.spec = { id: T.id, cx: cx, cy: cy, h: h, ax: ax, rot: rot, bw: bw, bh: bh, maxIter: maxIter, gs: gs };
  pending[T.id] = T;
  if (worker) worker.postMessage({ t: 'job', spec: T.spec, front: !!front });
  return T;
}

function dropTile(T) {
  if (!T || T.done || !pending[T.id]) return;
  delete pending[T.id];
  T.sc = null;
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

// samples of T per cell of a view of half-height s (the scarcer axis)
function density(T, s) {
  var dy = s * T.bh / (G.h * T.h), dx = s * G.asp * T.bw / (G.w * T.ax);
  return dx < dy ? dx : dy;
}

// How far the view (cx, cy, s, rot) reaches in tile T, as a fraction of the tile's half-extents:
// <= 1 means every corner is on the tile. _ov: whether the two overlap at all.
var _ov = false;
function reach(cx, cy, s, rot, T) {
  var cv = Math.cos(rot), sv = Math.sin(rot), dx = cx - T.cx, dy = cy - T.cy, a = s * G.asp;
  var u0 = dx * T.c + dy * T.s, v0 = -dx * T.s + dy * T.c;
  // the view's half-axes in the tile's frame
  var xu = (cv * T.c + sv * T.s) * a, xv = (-cv * T.s + sv * T.c) * a, yu = (-sv * T.c + cv * T.s) * s, yv = (sv * T.s + cv * T.c) * s;
  var eu = Math.abs(xu) + Math.abs(yu), ev = Math.abs(xv) + Math.abs(yv);
  _ov = u0 - eu < T.ax && u0 + eu > -T.ax && v0 - ev < T.h && v0 + ev > -T.h;
  var mu = (Math.abs(u0) + eu) / T.ax, mv = (Math.abs(v0) + ev) / T.h;
  return mu > mv ? mu : mv;
}

// is the point inside the middle `f` of tile T?
function holds(T, x, y, f) {
  var dx = x - T.cx, dy = y - T.cy;
  return Math.abs(dx * T.c + dy * T.s) <= T.ax * f && Math.abs(-dx * T.s + dy * T.c) <= T.h * f;
}

// The tile to draw a view from: of those that cover all of it, the least oversampled of the
// sharp ones, else the sharpest. _bd: its samples per cell.
var _bd = 0;
function bestTile(sc, cx, cy, s, rot) {
  var tiles = sc.tiles, F = null, bd = 0;
  for (var q = 0; q < tiles.length; q++) {
    var T = tiles[q];
    if (reach(cx, cy, s, rot, T) > COVER) continue;
    var d = density(T, s);
    if (!F || (d >= D_GOOD ? (bd < D_GOOD || d < bd) : (bd < D_GOOD && d > bd))) { F = T; bd = d; }
  }
  if (!F && sc.base && sc.base.done) { F = sc.base; bd = density(F, s); }
  _bd = bd;
  return F;
}

// what this frame draws from, best first: sc.F alone when it is sharp enough, else the sharper
// tiles that reach part of the view, then sc.F under them
var _key = [0, 0, 0];
function choose(sc) {
  var F = bestTile(sc, sc.cx, sc.cy, sc.s, sc.rot), cand = sc.cand, n = 0;
  sc.F = F; sc.dF = _bd;
  if (F && _bd < 0.75) {
    var tiles = sc.tiles;
    for (var q = 0; q < tiles.length; q++) {
      var T = tiles[q];
      if (T === F) continue;
      var d = density(T, sc.s);
      if (d <= _bd || d > 4) continue;
      reach(sc.cx, sc.cy, sc.s, sc.rot, T);
      if (!_ov) continue;
      var key = d >= D_GOOD ? d : 6 - d;
      if (n === 3 && key >= _key[2]) continue;
      if (n < 3) n++;
      var p = n - 1;
      while (p > 0 && _key[p - 1] > key) { cand[p] = cand[p - 1]; _key[p] = _key[p - 1]; p--; }
      cand[p] = T; _key[p] = key;
    }
  }
  if (F) cand[n++] = F;
  cand.length = n;
}

// A new tile joins the pyramid; one it replaces, or the least useful one, leaves.
function keepTile(sc, T) {
  var tiles = sc.tiles, q, U;
  if (!T.base) {
    var tFits = reach(sc.cx, sc.cy, sc.s, sc.rot, T) <= COVER;
    for (q = tiles.length - 1; q >= 0; q--) {
      U = tiles[q];
      if (U.base || Math.abs(Math.log2(U.h / T.h)) > 0.45) continue;
      // same zoom level: the older one goes, unless it is the only one of the two under the view
      if (tFits || reach(sc.cx, sc.cy, sc.s, sc.rot, U) > COVER) tiles.splice(q, 1);
    }
  }
  tiles.push(T);
  tiles.sort(function (a, b) { return a.h - b.h; });
  while (tiles.length > MAXT) {
    var out = -1, score = 0;
    for (q = 0; q < tiles.length; q++) {
      U = tiles[q];
      if (U.base || U === T) continue;
      var d = density(U, sc.s), sc1;
      reach(sc.cx, sc.cy, sc.s, sc.rot, U);
      if (d > 6) sc1 = 100 + d;                              // far finer than anything in view
      else if (!_ov) sc1 = 50 - Math.abs(Math.log2(d));      // off to the side
      else {
        // crowded levels go first, the ones near the view last
        var lo = q > 0 ? tiles[q - 1].h : U.h / 16, hi = q < tiles.length - 1 ? tiles[q + 1].h : U.h * 16;
        sc1 = 10 - Math.log2(hi / lo) + 0.6 * Math.abs(Math.log2(d));
      }
      if (out < 0 || sc1 > score) { out = q; score = sc1; }
    }
    if (out < 0) break;
    tiles.splice(out, 1);
  }
}

// ---- scenes --------------------------------------------------------------------------
function newScene(k, front) {
  var portrait = G.asp < 1;
  var s0 = portrait ? Math.max(1.5, 1.3 / G.asp) : Math.max(1.3, 1.5 / G.asp);
  var d = DIVES[k % DIVES.length];
  // the base tile: a square holding the widest view at any angle, with room to pan
  var R = s0 * Math.sqrt(1 + G.asp * G.asp) * 1.25 + 0.3;
  var nb = Math.min(1100, Math.ceil(1.05 * Math.max(G.w * R / (s0 * G.asp), G.h * R / s0)));
  var bh = Math.ceil(2 * MARGIN * QUAL * G.h);
  var sc = {
    cx: -0.7, cy: 0, s: s0, s0: s0, rot: portrait ? Math.PI / 2 : 0, c0x: -0.7, c0y: 0, R: R, sMin: 1.0e-14 * bh / MARGIN,
    tx: d[0], ty: d[1], ek: 1.3, tiles: [], cand: [], base: null, B: null, F: null, dF: 0, lastF: 0,
    age: 0, auto: 0, autoAt: 0, steered: false, pick: false, back: false, backS: 0, backs: 0, bored: 0, bottom: 0,
    zv: 0, vx: 0, vy: 0, px: -0.7, py: 0, ps: s0,
    dive: k, cdf: null, end: d[2], lut: new Uint32Array(LE * LL), lutAge: 0
  };
  sc.base = newTile(sc, sc.cx, sc.cy, R, R, 0, nb, nb, 200, 1.5, front);
  sc.base.base = true;
  return sc;
}

function dropScene(sc) { if (sc) { dropTile(sc.B); sc.B = null; if (sc.base && !sc.base.done) dropTile(sc.base); } }

function nextDive() {
  if (S.next) return;
  var k;
  do { k = (Math.random() * DIVES.length) | 0; } while (k === S.cur.dive);
  S.next = newScene(k, false);
  stat.dives++;
}

// the iteration cap for a tile of half-height h: from how deep the escapes ran in the tiles
// either side of it in scale
function iterCap(sc, h) {
  var tiles = sc.tiles, lo = null, hi = null, p;
  for (var q = 0; q < tiles.length; q++) { if (tiles[q].h <= h) lo = tiles[q]; else { hi = tiles[q]; break; } }
  if (lo && hi) { var f = clamp(Math.log2(h / lo.h) / Math.log2(hi.h / lo.h), 0, 1); p = lo.p98 * Math.pow(hi.p98 / lo.p98, f); }
  else p = (lo || hi).p98;
  return clamp(Math.round(p * 1.7 + 260), 260, 4000);
}

// keep the camera where the base tile covers the whole view
function clampCam(sc) {
  if (sc.s > sc.s0) sc.s = sc.s0; else if (sc.s < sc.sMin) sc.s = sc.sMin;
  var lim = Math.max(0, sc.R * 0.985 - sc.s * Math.sqrt(1 + G.asp * G.asp));
  var dx = sc.cx - sc.c0x, dy = sc.cy - sc.c0y, r = Math.hypot(dx, dy);
  if (r > lim) { r = lim / r; sc.cx = sc.c0x + dx * r; sc.cy = sc.c0y + dy * r; }
}

// worth diving at: some range of escape times, not mostly lake, and some of it close to the set
// (plain bands far outside have none; on the stock dives `near` never falls below 0.17)
function interesting(T) { return T.spread >= 0.12 && T.inside <= 0.6 && T.near >= 0.06; }

// is the point in the middle `f` of the view?
function inView(sc, x, y, f) {
  var dx = x - sc.cx, dy = y - sc.cy, cv = Math.cos(sc.rot), sv = Math.sin(sc.rot);
  return Math.abs(dx * cv + dy * sv) <= sc.s * G.asp * f && Math.abs(-dx * sv + dy * cv) <= sc.s * f;
}

// The autopilot's aim once the user has moved the camera: the best stretch of shoreline of
// the tile in view, if it is on screen; the middle of the view if there is shoreline but not
// there; and if the view is a flat patch or a lake, back out until there is some.
function pickTarget(sc) {
  var F = sc.F;
  sc.pick = false; sc.ek = 0.8;
  if (!F) return;
  if (!interesting(F) && !F.base && sc.s < sc.s0 * 0.98) { sc.back = true; sc.backS = sc.s; return; }
  sc.back = false;
  if (inView(sc, F.bestX, F.bestY, 0.8)) { sc.tx = F.bestX; sc.ty = F.bestY; }
  else { sc.tx = sc.cx; sc.ty = sc.cy; }
}

function request(sc, cx, cy, s, margin, q, ahead) {
  var bw = Math.ceil(2 * MARGIN * QUAL * q * G.w), bh = Math.ceil(2 * MARGIN * QUAL * q * G.h);
  var h = Math.max(s * margin, 1.0e-14 * bh);
  // not past the base tile: there is nothing sharper to say out there
  if (h > sc.base.h * 0.9) return;
  sc.B = newTile(sc, cx, cy, h, h * G.asp, sc.rot + ROT_RATE * (touching() ? 0 : 1), bw, bh, iterCap(sc, h), 1.5 * q, true);
  sc.B.ahead = !!ahead;
  stat.reqs++;
}

// One tile on order at a time: is the one on order still wanted, and if none is, which next?
function plan(sc) {
  var B = sc.B, auto = sc.auto > 0 && !sc.back;
  var lead = clamp(stat.lat * 0.0015 + 0.05, 0.2, 1.5);        // seconds until a tile asked for now is on screen
  if (B && !B.done) {
    // the camera has left it, or the zoom has: it would be of no use when it lands
    // (a tile that will only reach part of the view, or be a little soft, is still worth having)
    var gone;
    if (B.ahead && auto) gone = !holds(B, sc.tx, sc.ty, 1) && !holds(B, sc.cx, sc.cy, 1);
    else { reach(sc.cx, sc.cy, sc.s, sc.rot, B); gone = !_ov; }
    if (gone || sc.s > 3 * B.h || density(B, sc.s) < 0.2) { dropTile(B); sc.B = null; stat.drops++; }
    else {
      // a worker that has gone quiet: build on this thread instead
      if (worker && performance.now() - B.t0 > 9000) stopWorker();
      return;
    }
  }
  var moving = active() || Math.abs(sc.zv) > 0.05 && !auto;
  // where the camera will be when a tile asked for now lands
  // (the autopilot keeps going; a finger may stop any moment; a flick coasts to a stop)
  var tl = auto ? lead : touching() ? Math.min(lead, 0.15) : (1 - Math.exp(-4.5 * lead)) / 4.5;
  var tz = auto || sc.back ? lead : touching() ? Math.min(lead, 0.15) : (1 - Math.exp(-9 * lead)) / 9;
  var ps = clamp(sc.s * Math.pow(2, -sc.zv * tz), sc.sMin, sc.s0), pcx = sc.cx + sc.vx * tl, pcy = sc.cy + sc.vy * tl;
  var lim = Math.max(0, sc.R * 0.985 - ps * Math.sqrt(1 + G.asp * G.asp)), dx = pcx - sc.c0x, dy = pcy - sc.c0y, r = Math.hypot(dx, dy);
  if (r > lim) { r = lim / r; pcx = sc.c0x + dx * r; pcy = sc.c0y + dy * r; }
  var dNow = sc.dF;
  bestTile(sc, pcx, pcy, ps, sc.rot);
  var dThen = _bd;
  if (dNow < D_OK || dThen < D_OK) {
    // nothing sharp under the view, now or shortly: a tile for where it is heading. When what
    // is there is very coarse, a quarter-size tile first: it lands four times sooner.
    // (the faster the pan, the wider the tile: it is softer, and nobody can tell at that speed)
    var mg = moving ? clamp(MARGIN_MOVING + 0.35 * Math.hypot(sc.vx, sc.vy) / sc.s, MARGIN_MOVING, 2.6) : MARGIN;
    request(sc, pcx, pcy, sc.zv < -0.2 ? ps * 1.25 : ps, mg, dNow < 0.45 && dThen < 0.45 && moving ? 0.5 : 1, false);
    return;
  }
  if (sc.zv > 0.03) {
    // zooming in: the next level down, ready before the one in view runs out
    // (it takes over when the view fits in it, about where the one in view is down to a sample per cell)
    var h = Math.min(1.15 * sc.s / dNow, sc.s * 0.9), st = h / MARGIN;
    var tn = Math.max(0, Math.log2(sc.s * 1.05 / h) / sc.zv);
    if (tn > Math.max(1.2, 3 * lead)) return;
    var ax, ay;
    if (auto) { var e = Math.exp(-sc.ek * sc.auto * tn); ax = sc.tx + (sc.cx - sc.tx) * e; ay = sc.ty + (sc.cy - sc.ty) * e; }
    else { var tp = Math.min(tn, 0.3); ax = sc.cx + sc.vx * tp; ay = sc.cy + sc.vy * tp; }
    var tiles = sc.tiles;
    for (var q = 0; q < tiles.length; q++) { var T = tiles[q]; if (T.h >= h * 0.6 && T.h <= h * 1.3 && holds(T, ax, ay, 0.5)) return; }
    if (st > sc.sMin * 0.9) request(sc, ax, ay, st, MARGIN, 1, true);
    return;
  }
  // at rest on a tile built for somewhere else: one for exactly here
  if (!moving && dNow < D_GOOD && sc.s < sc.s0 * 0.98) request(sc, sc.cx, sc.cy, sc.s, MARGIN, 1, false);
}

function stepScene(sc, dt) {
  if (!sc.base.done) return;
  var touch = touching();
  sc.age += dt;
  if (!touch) sc.rot += ROT_RATE * dt;
  choose(sc);
  var F = sc.F;
  if (!sc.cdf) sc.cdf = new Float32Array(F.cdf);
  var cdf = sc.cdf, ac = F.cdf, ck = 1 - Math.exp(-2.2 * dt);
  for (var q = 0; q < CN + 2; q++) cdf[q] += (ac[q] - cdf[q]) * ck;
  var fresh = F.id !== sc.lastF;
  sc.lastF = F.id;

  if (!touch && !coasting() && S.time >= sc.autoAt && sc === S.cur) {
    sc.auto = Math.min(1, sc.auto + dt / 2.5);
    if (sc.pick) pickTarget(sc);
    if (sc.back) {
      // backing out of a flat patch until a tile with shoreline on screen is under the view;
      // if that is a long way up, a fresh dive instead
      sc.s *= Math.pow(2, BACK_RATE * sc.auto * dt);
      if (sc.s >= sc.s0 * 0.98) { sc.back = false; sc.steered = false; var d = DIVES[sc.dive % DIVES.length]; sc.tx = d[0]; sc.ty = d[1]; sc.ek = 0.8; }
      else if (interesting(F) && sc.dF > 0.7 && inView(sc, F.bestX, F.bestY, 0.7)) { sc.back = false; sc.tx = F.bestX; sc.ty = F.bestY; sc.ek = 0.8; }
      else if (sc.s > sc.backS * Math.pow(2, BACK_MAX)) nextDive();
    } else {
      // how far off the middle the target is, in view half-heights
      var off = Math.hypot(sc.tx - sc.cx, sc.ty - sc.cy) / sc.s;
      if (fresh && !F.base && sc.dF < 2.6 && off < 0.35) {
        // nothing to look at: a lake filling the view, or every sample escaping at the same time
        sc.bored = interesting(F) ? 0 : sc.bored + 1;
        if (sc.steered && interesting(F) && inView(sc, F.bestX, F.bestY, 0.8)) { sc.tx = F.bestX; sc.ty = F.bestY; sc.ek = 0.8; }
        if (sc.bored >= 2) {
          sc.bored = 0;
          if (sc.steered && sc.backs < 2) { sc.backs++; sc.back = true; sc.backS = sc.s; } else nextDive();
        }
      }
      // the dive eases off if it outruns the tiles, and waits for the camera to get over the target
      var hold = clamp((sc.dF - 0.6) / 0.2, 0, 1) * clamp(1.3 - off * 1.7, 0.12, 1);
      if (sc.dF < 0.7) stat.holds++;
      sc.s *= Math.pow(2, -BASE_RATE * sc.auto * hold * dt);
      var k = 1 - Math.exp(-sc.ek * sc.auto * dt);
      sc.cx += (sc.tx - sc.cx) * k; sc.cy += (sc.ty - sc.cy) * k;
      // the bottom: doubles run out; or the small copy the dive was heading for has arrived
      if (sc.s <= sc.sMin * 1.02) { sc.bottom += dt; if (sc.bottom > 0.6) nextDive(); }
      else if (!sc.steered && sc.s < sc.end) nextDive();
    }
  }
  clampCam(sc);
  // how the camera is moving (smoothed), for aiming the next tile
  if (dt > 0) {
    var vk = 1 - Math.exp(-12 * dt);
    sc.zv += (Math.log2(sc.ps / sc.s) / dt - sc.zv) * vk;
    sc.vx += ((sc.cx - sc.px) / dt - sc.vx) * vk; sc.vy += ((sc.cy - sc.py) / dt - sc.vy) * vk;
  }
  sc.px = sc.cx; sc.py = sc.cy; sc.ps = sc.s;
  choose(sc);      // again, for where the camera is now: this is what the frame draws from
  plan(sc);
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
  M.T = T; M.ox = o[0]; M.oy = o[1]; M.ix = a[0] - o[0]; M.iy = a[1] - o[1]; M.jx = b[0] - o[0]; M.jy = b[1] - o[1];
  // the light, turned into the tile's frame, scaled so 0.5 * LL + slope . light is the light level
  var la = S.time * 0.11 + 2.2 + sc.rot - T.rot;
  M.lx = Math.cos(la) * 0.5 / 511.5 * LL; M.ly = Math.sin(la) * 0.5 / 511.5 * LL;
}

var MAPS = [{}, {}, {}, {}];
var DRY = false;     // test hook: paint() only counts the cells no tile covers
var SA = [0, 0, 0, 0], SB = [0, 0, 0, 0];      // per tile, the cells [SA, SB) of the row it covers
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

// the cells i of row j with 0 <= f0 + i * d < n, intersected with [_lo, _hi)
var _lo = 0, _hi = 0;
function clip(f0, d, n) {
  var E = 1e-3, a, b;
  if (d > 1e-12) { a = Math.ceil((E - f0) / d); b = Math.ceil((n - E - f0) / d); }
  else if (d < -1e-12) { a = Math.floor((n - E - f0) / d) + 1; b = Math.floor((E - f0) / d) + 1; }
  else if (f0 < E || f0 > n - E) { _hi = _lo; return; }
  else return;
  if (a > _lo) _lo = a;
  if (b < _hi) _hi = b;
}

// a lake cell (inside the set): rings woven from how close the orbit came to zero
function lake(v, i, j, shift) {
  var t = (v & 0xFFFFF) * (1 / 2048) - 1;
  var u = t * 0.9 + shift * 4; u -= Math.floor(u); u = u < 0.5 ? u * 2 : 2 - u * 2;
  var p = ((((t * 0.045 + shift + 0.45) * PAL_N) | 0) & (PAL_N - 1)) * 3, kq = 0.34 + 0.42 * u;
  drawChar(CH[(NR - 20 + u * 15) | 0], i, j, (14 + PAL[p] * kq) | 0, (12 + PAL[p + 1] * kq) | 0, (26 + PAL[p + 2] * kq) | 0, 1);
}

// cells [i0, i1) of row j, from the tile mapped by M; only those whose hash is in [lo, hi)
function run(M, L, j, i0, i1, shift, lo, hi) {
  var T = M.T, buf = T.buf, bw = T.bw, ix = M.ix, iy = M.iy, lx = M.lx, ly = M.ly, half = LL * 0.5;
  var fi = M.ox + j * M.jx + i0 * ix, fj = M.oy + j * M.jy + i0 * iy, v, w, i;
  if (lo <= 0 && hi >= 1) {
    for (i = i0; i < i1; i++, fi += ix, fj += iy) {
      v = buf[(fj | 0) * bw + (fi | 0)];
      if (v >= 0xFFF00000) { lake(v, i, j, shift); continue; }
      w = L[((v >>> 22) << 3) | ((half + ((v << 12) >> 22) * lx + ((v << 22) >> 22) * ly) | 0)];
      drawChar(CH[w >>> 24], i, j, (w >>> 16) & 255, (w >>> 8) & 255, w & 255, 1);
    }
    return;
  }
  var hash = G.hash, row = j * G.w, hv;
  for (i = i0; i < i1; i++, fi += ix, fj += iy) {
    hv = hash[row + i];
    if (hv < lo || hv >= hi) continue;
    v = buf[(fj | 0) * bw + (fi | 0)];
    if (v >= 0xFFF00000) { lake(v, i, j, shift); continue; }
    w = L[((v >>> 22) << 3) | ((half + ((v << 12) >> 22) * lx + ((v << 22) >> 22) * ly) | 0)];
    drawChar(CH[w >>> 24], i, j, (w >>> 16) & 255, (w >>> 8) & 255, w & 255, 1);
  }
}

// draw the cells of scene sc whose dissolve hash lies in [lo, hi): each from the first of the
// scene's tiles (best first) that covers it
function paint(sc, lo, hi) {
  var cand = sc.cand, n = cand ? cand.length : 0;
  if (!n) { paintBlank(lo, hi); return 0; }
  var W = G.w, H = G.h, L = sc.lut, q, M, i, k, end, blank = 0;
  for (q = 0; q < n; q++) mapTile(sc, cand[q], MAPS[q]);
  var shift = S.time * 0.035 + sc.dive * 0.37;
  // a quarter of the shading table per frame (all of it the first time): it drifts slowly
  if (DRY) L = null; else if (sc.lutAge++ === 0) buildLut(sc, shift, 1, 0); else buildLut(sc, shift, 4, sc.lutAge & 3);
  for (var j = 0; j < H; j++) {
    for (q = 0; q < n; q++) {
      M = MAPS[q]; _lo = 0; _hi = W;
      clip(M.ox + j * M.jx, M.ix, M.T.bw); clip(M.oy + j * M.jy, M.iy, M.T.bh);
      SA[q] = _lo; SB[q] = _hi;
    }
    i = 0;
    while (i < W) {
      for (k = 0; k < n; k++) if (SA[k] <= i && i < SB[k]) break;
      end = k < n ? SB[k] : W;
      for (q = 0; q < k; q++) if (SA[q] > i && SA[q] < end) end = SA[q];
      if (k < n) { if (L) run(MAPS[k], L, j, i, end, shift, lo, hi); }
      else {
        // nothing computed here (cannot happen while the camera is inside the base tile): faint dots
        if (L) for (q = i + ((i + j) & 1); q < end; q += 2) drawChar('.', q, j, 50, 58, 92, 1);
        blank += end - i;
      }
      i = end;
    }
  }
  return blank;
}

// ---- input ---------------------------------------------------------------------------
// Listeners only add up what the fingers did since the last frame; input() applies it.
var I = {
  n: 0, mouse: false, px: 0, py: 0, dist: 0,       // fingers down, and their centroid and spread at the last event
  panX: 0, panY: 0, zoom: 0, ax: 0, ay: 0,          // since the last frame: pan (px), zoom (octaves, + in) about (ax, ay)
  wheel: 0, wx: 0, wy: 0,                           // wheel zoom still to play out, about (wx, wy)
  tapX: 0, tapY: 0, tap: false, sx: 0, sy: 0, st: 0, still: false,
  vx: 0, vy: 0, vz: 0, moved: 0                     // momentum: px/s, octaves/s; when the fingers last moved
};

function touching() { return I.n > 0 || I.mouse; }
// is the user moving the camera right now (a held, still finger is not)?
function active() { return coasting() || touching() && S.time - I.moved < 0.3; }
function coasting() { return I.vx !== 0 || I.vy !== 0 || I.vz !== 0 || I.wheel !== 0; }

function centre(e) {
  var t = e.touches, n = t.length, x = 0, y = 0;
  for (var q = 0; q < n; q++) { x += t[q].clientX; y += t[q].clientY; }
  I.px = x / n; I.py = y / n;
  I.dist = n > 1 ? Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY) : 0;
}
function onTouch(e) {
  if (state.currentMode !== MODE) return;
  if (e.cancelable) e.preventDefault();
  var n = e.touches.length, was = I.n;
  if (n !== was) {
    // a finger came or went: start measuring again from here, so nothing jumps
    if (n > 0) centre(e);
    if (was === 0 && n === 1) { I.sx = I.px; I.sy = I.py; I.st = performance.now(); I.still = true; }
    else if (n === 0 && I.still && e.type === 'touchend' && performance.now() - I.st < 400) { I.tap = true; I.tapX = I.sx; I.tapY = I.sy; I.still = false; }
    else if (n > 1) I.still = false;
    I.n = n;
    return;
  }
  if (!n) return;
  var x0 = I.px, y0 = I.py, d0 = I.dist;
  centre(e);
  I.panX += I.px - x0; I.panY += I.py - y0;
  if (n > 1 && d0 > 8 && I.dist > 8) { I.zoom += Math.log2(I.dist / d0); I.ax = I.px; I.ay = I.py; }
  if (I.still && Math.hypot(I.px - I.sx, I.py - I.sy) > 10) I.still = false;
}
function onMouseDown(e) {
  if (state.currentMode !== MODE || e.button !== 0) return;
  I.mouse = true; I.px = I.sx = e.clientX; I.py = I.sy = e.clientY; I.still = true;
}
function onMouseMove(e) {
  I.wx = e.clientX; I.wy = e.clientY;
  if (!I.mouse) return;
  I.panX += e.clientX - I.px; I.panY += e.clientY - I.py; I.px = e.clientX; I.py = e.clientY;
  if (I.still && Math.hypot(I.px - I.sx, I.py - I.sy) > 5) I.still = false;
}
function onMouseUp() {
  if (!I.mouse) return;
  I.mouse = false;
  if (I.still) { I.tap = true; I.tapX = I.sx; I.tapY = I.sy; I.still = false; }
}
function onWheel(e) {
  if (state.currentMode !== MODE) return;
  e.preventDefault();
  var dy = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1);
  // (a trackpad pinch arrives as small ctrl-wheel steps)
  I.wheel = clamp(I.wheel - dy * (e.ctrlKey ? 0.02 : 0.004), -6, 6);
  I.wx = e.clientX; I.wy = e.clientY;
}
function noGesture(e) { e.preventDefault(); }      // Safari's own pinch-zoom of the page
function listen(on) {
  var cv = state.canvas;
  if (!cv || on === listening) return;
  var f = on ? 'addEventListener' : 'removeEventListener', np = on ? { passive: false } : undefined;
  cv[f]('touchstart', onTouch, np); cv[f]('touchmove', onTouch, np); cv[f]('touchend', onTouch, np); cv[f]('touchcancel', onTouch, np);
  cv[f]('mousedown', onMouseDown); window[f]('mousemove', onMouseMove); window[f]('mouseup', onMouseUp);
  cv[f]('wheel', onWheel, np);
  cv[f]('gesturestart', noGesture, np); cv[f]('gesturechange', noGesture, np);
  listening = on;
}

// screen px (relative to the middle of the grid) -> a world offset from the view centre
function toWorld(sc, px, py, out) {
  var k = 2 * sc.s / (G.h * G.ch), cv = Math.cos(sc.rot), sv = Math.sin(sc.rot);
  var lu = px * k, lv = py * k;
  out[0] = lu * cv - lv * sv; out[1] = lu * sv + lv * cv;
}
var _w = [0, 0];

// zoom by z octaves (+ in) keeping the world point under screen point (x, y) where it is
function zoomAt(sc, z, x, y) {
  var s1 = clamp(sc.s * Math.pow(2, -z), sc.sMin, sc.s0);
  toWorld(sc, x - G.w * G.cw / 2, y - state.NAV_H - G.h * G.ch / 2, _w);
  var f = 1 - s1 / sc.s;
  sc.cx += _w[0] * f; sc.cy += _w[1] * f; sc.s = s1;
}

function input(dt) {
  var sc = S.cur;
  pointer.clicked = false;                           // the engine's own click flag: not used here
  if (state.currentMode !== MODE || !sc.base || !sc.base.done) { I.panX = I.panY = I.zoom = 0; I.tap = false; return; }
  var touch = touching(), dx = I.panX, dy = I.panY, z = I.zoom, used = false;
  I.panX = I.panY = I.zoom = 0;
  if (touch) {
    // the fingers' velocity, smoothed (touch moves do not line up with frames)
    if (dt > 0) {
      var a = 1 - Math.exp(-18 * dt);
      I.vx += (dx / dt - I.vx) * a; I.vy += (dy / dt - I.vy) * a; I.vz += (z / dt - I.vz) * a;
    }
    if (dx || dy || z) I.moved = S.time;
    used = true;
  } else if (I.vx || I.vy || I.vz) {
    // let go: a finger that had stopped leaves it where it is, a flick coasts
    if (S.time - I.moved > 0.09 && I.moved >= 0) { I.vx = I.vy = I.vz = 0; }
    else {
      I.moved = -1;
      dx = I.vx * dt; dy = I.vy * dt; z = I.vz * dt; I.ax = I.px; I.ay = I.py;
      var fr = Math.exp(-4.5 * dt), sp = Math.hypot(I.vx, I.vy);
      if (sp > 3200) { I.vx *= 3200 / sp; I.vy *= 3200 / sp; }
      I.vx *= fr; I.vy *= fr; I.vz = clamp(I.vz, -5, 5) * Math.exp(-9 * dt);
      if (Math.hypot(I.vx, I.vy) < 25) I.vx = I.vy = 0;
      if (Math.abs(I.vz) < 0.05) I.vz = 0;
      used = true;
    }
  }
  if (z) zoomAt(sc, z, I.ax, I.ay);
  if (I.wheel) {
    var wz = I.wheel * (1 - Math.exp(-14 * dt));
    if (Math.abs(I.wheel) < 0.004) { wz = I.wheel; I.wheel = 0; } else I.wheel -= wz;
    zoomAt(sc, wz, I.wx, I.wy);
    used = true;
  }
  if (dx || dy) { toWorld(sc, dx, dy, _w); sc.cx -= _w[0]; sc.cy -= _w[1]; }
  if (used) {
    // the autopilot stands down, and when it comes back it starts from here
    sc.autoAt = S.time + IDLE; sc.auto = 0; sc.back = false;
    if (dx || dy || z || I.wheel) { sc.steered = true; sc.pick = true; sc.backs = 0; sc.bored = 0; sc.bottom = 0; sc.tx = sc.cx; sc.ty = sc.cy; }
  }
  if (I.tap) {
    // a tap: dive at that point, now
    I.tap = false;
    toWorld(sc, I.tapX - G.w * G.cw / 2, I.tapY - state.NAV_H - G.h * G.ch / 2, _w);
    sc.tx = sc.cx + _w[0]; sc.ty = sc.cy + _w[1]; sc.ek = 1.2;
    sc.steered = true; sc.pick = false; sc.back = false; sc.backs = 0; sc.bored = 0; sc.autoAt = S.time; sc.auto = Math.max(sc.auto, 0.25);
    I.vx = I.vy = I.vz = 0;
  }
  clampCam(sc);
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
  var old = S && S.cur && S.cur.base && S.cur.base.done ? S.cur : null;
  G = buildGrid();
  dropAll();
  startWorker();
  // the first dive dissolves in over a blank scene as soon as its base tile lands
  S = { cur: { cand: [], tiles: [], base: null, dive: -1, s: 1, s0: 1, cx: 0, cy: 0 }, old: null, next: null, fade: 1, time: 0, lastT: state.time };
  S.next = newScene(old ? old.dive : (Math.random() * DIVES.length) | 0, true);
  if (old) {
    // the grid changed (a rotation, a resize): carry on from the same place
    var nx = S.next;
    nx.s = Math.min(old.s, nx.s0); nx.cx = old.cx; nx.cy = old.cy; nx.rot = old.rot; nx.tx = old.tx; nx.ty = old.ty;
    nx.steered = old.steered; nx.pick = old.steered; nx.px = nx.cx; nx.py = nx.cy; nx.ps = nx.s;
  }
  I.n = 0; I.mouse = false; I.panX = I.panY = I.zoom = I.wheel = I.vx = I.vy = I.vz = 0; I.tap = false;
  stat.n = 0; stat.worst = 0; stat.slow = 0; stat.last = 0; stat.maxBlank = 0;
  listen(true);
  // test hook (screenshot harness): stats; reset() restarts the counts; dive(k) starts dive k;
  // run(sec) fast-forwards the dive without painting (tiles built on this thread)
  window.__microdive = function () {
    var c = S && S.cur, now = performance.now(), F = c && c.F;
    return c && {
      cols: G.w, rows: G.h, cells: G.w * G.h, font: state.FONT_SIZE, cw: G.cw, ch: G.ch, worker: !!worker,
      depth: +Math.log2(c.s0 / c.s).toFixed(2), s: c.s, s0: c.s0, cx: c.cx, cy: c.cy, dive: c.dive, bored: c.bored,
      auto: +(c.auto || 0).toFixed(2), back: !!c.back, steered: !!c.steered, touching: touching(), d: +(c.dF || 0).toFixed(2), pyr: c.tiles.length, drawn: c.cand.length,
      maxIter: F ? F.maxIter : 0, near: F ? +F.near.toFixed(3) : 0, inside: F ? +F.inside.toFixed(3) : 0, spread: F ? +F.spread.toFixed(2) : 0,
      samples: F ? F.bw * F.bh : 0, building: !!(c.B && !c.B.done), tileMs: +stat.tileMs.toFixed(1), latMs: +stat.lat.toFixed(0),
      frameMs: +stat.frame.toFixed(2), paintMs: +stat.paint.toFixed(2), worstMs: +stat.worst.toFixed(2),
      fps: stat.n > 1 ? +((stat.n - 1) * 1000 / (stat.last - stat.t0)).toFixed(1) : 0, frames: stat.n, slowFrames: stat.slow, worstGapMs: +stat.gap.toFixed(1),
      sinceMs: +(now - stat.t0).toFixed(0), holds: stat.holds, dives: stat.dives, tiles: stat.tiles, reqs: stat.reqs, drops: stat.drops, fade: S.fade,
      blank: stat.blank, maxBlank: stat.maxBlank, minD: +stat.minD.toFixed(2)
    };
  };
  window.__microdive.reset = function () { stat.n = 0; stat.worst = 0; stat.slow = 0; stat.gap = 0; stat.holds = 0; stat.maxBlank = 0; stat.minD = 9; };
  window.__microdive.dive = function (k) { dropAll(); S.cur = newScene(k, true); S.old = null; S.next = null; S.fade = 1; allHere(); };
  // step(n): n frames of 1/60 s without drawing (tiles still come from the worker), counting uncovered cells
  window.__microdive.step = function (n) {
    DRY = true;
    for (var q = 0; q < n && S; q++) {
      tick(1 / 60);
      if (!worker) buildHere(performance.now() + 4);
      stat.blank = S.cur.base ? paint(S.cur, -1, 2) : 0; if (stat.blank > stat.maxBlank) stat.maxBlank = stat.blank;
      if (S.cur.dF < stat.minD) stat.minD = S.cur.dF;
    }
    DRY = false;
  };
  window.__microdive.run = function (sec) { for (var q = Math.round(sec * 60); q > 0 && S; q--) { tick(1 / 60); allHere(); } };
}

// build every pending tile on this thread, now (the fast-forward hook)
function allHere() {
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
  G = null; S = null;
  delete window.__microdive;
}

// one step of the dive
function tick(dt) {
  S.time += dt;
  input(dt);
  if (S.cur.base) stepScene(S.cur, dt);
  if (S.fade < 1) { S.fade += dt / 1.8; if (S.fade >= 1) { S.fade = 1; S.old = null; } }
  if (S.next && S.next.base.done) {
    var nx = S.next; S.next = null;
    dropScene(S.cur);
    S.old = S.cur; S.cur = nx; S.fade = 0;
    stepScene(nx, 0);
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

  tick(dt);
  if (!worker) buildHere(performance.now() + (state.isMobile ? 4 : 6));
  var t1 = performance.now();

  if ((stat.n & 3) === 1) buildPalette(S.time);      // it turns slowly: every fourth frame will do
  var blank;
  if (S.old && S.fade < 1) {
    var f = S.fade * S.fade * (3 - 2 * S.fade);
    paint(S.old, f, 2);
    blank = paint(S.cur, -1, f);
  } else blank = paint(S.cur, -1, 2);
  stat.blank = blank; if (blank > stat.maxBlank) stat.maxBlank = blank;

  var t2 = performance.now(), fr = t2 - t0;
  stat.frame += (fr - stat.frame) * 0.05; stat.paint += (t2 - t1 - stat.paint) * 0.05;
  if (fr > stat.worst) stat.worst = fr;
}

registerMode(MODE, { init: initMicrodive, render: renderMicrodive, cleanup: cleanupMicrodive });
