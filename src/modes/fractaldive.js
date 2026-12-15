import { clearCanvas, drawChar } from '../core/draw.js';
import { pointer } from '../core/pointer.js';
import { registerMode } from '../core/registry.js';
import { state } from '../core/state.js';
import { resize } from '../core/canvas.js';

// fractaldive: an endless dive into the Mandelbrot set, drawn only with characters.
// Every cell of the grid is a glyph, coloured by escape time. The escape times in view are
// rank-equalised (a running histogram), so every frame uses the whole glyph ramp and the whole
// palette however deep the dive is: slow escapes (close to the set) get heavy letters and burn
// towards white, fast ones thin out to punctuation. The log of the distance estimate doubles as
// a height field lit by a slowly turning light, so the filaments stand up as ridges. No shader,
// no image: the CPU does the maths and drawChar does the painting.
//
// How it stays fast: the fractal is never iterated per frame. A "tile" (a sample buffer about
// twice the grid in each direction) is computed for a scale one octave ahead of the camera, a few
// milliseconds per frame, paced by how far the zoom has got. Each frame only resamples the
// newest finished tile (and the one before it, which covers twice the area, at the edges),
// which costs the same whether a sample took 50 iterations or 5000. If the dive outruns
// the builder, the zoom eases off until the next tile is ready.
//
// Each dive heads for the centre of a tiny copy of the set (found offline by Newton's method,
// good to the last digit of a double), so the view stays on the boundary all the way down.
// When the copy itself comes into view, or the doubles run out of digits, the picture
// dissolves into the next dive. Drag steers, a tap dives at that point, pinch / wheel sets
// the speed; once steered, an autopilot keeps to the shore.

var MODE = 'fractaldive';
var TAU = Math.PI * 2;
var FONT_K = 0.62, WEIGHT = 0.1;
// light -> heavy
var RAMP = ',:;!li1=+xvcr><}{][tzjneuao@#0&8%BQ$';
var NR = RAMP.length;
var MARGIN = 1.2;          // tile covers this much more than the view it is built for
var QUAL = 0.8;            // samples per cell when a tile is about to be replaced
var BASE_RATE = 0.5;       // octaves per second
var ROT_RATE = 0.02;       // rad per second
var BAIL = 1e4;
var PAL_N = 1024;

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
var CB = 18, CN = 14 * CB;   // escape-time histogram: CB bins per octave of log2(iterations)

var G = null;      // grid: w, h, cw, ch, asp, hash
var S = null;      // sim: cur scene, old scene (dissolving out), next scene (being prepared)
var speed = 1, pinch0 = 0, pinchS0 = 1, pinchUntil = 0, listening = false;
var dragging = false, lastPX = 0, lastPY = 0;
var PAL = new Uint8Array(PAL_N * 3);
var stat = { frame: 0, paint: 0, build: 0, worst: 0, holds: 0, dives: 0, tiles: 0 };

function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }

// ---- the fractal ---------------------------------------------------------------------
// One point. Leaves: _ld = log2 of the distance to the set (escaped points), _tr = -1, or,
// for a point inside, the smallest |z|^2 on its orbit (the lakes' weave); _it = iterations.
var _ld = 0, _tr = -1, _it = 0;
function iterate(cx, cy, maxIter, floorLd) {
  var zx = 0, zy = 0, x2 = 0, y2 = 0, dzx = 0, dzy = 0, px = 0, py = 0, pn = 8, pc = 0, trap = 1e9, m, dx, dy, t;
  for (var i = 0; i < maxIter; i++) {
    t = 2 * (zx * dzx - zy * dzy) + 1; dzy = 2 * (zx * dzy + zy * dzx); dzx = t;
    zy = 2 * zx * zy + cy; zx = x2 - y2 + cx;
    x2 = zx * zx; y2 = zy * zy; m = x2 + y2;
    if (m > BAIL) {
      // distance estimate |z| ln|z| / |z'|
      t = Math.log2(Math.sqrt(m / (dzx * dzx + dzy * dzy)) * 0.5 * Math.log(m));
      _ld = t > floorLd ? t : floorLd; _tr = -1; _it = i + 4.73 - Math.log2(Math.log(m));   // smooth count (4.73: bailout 1e4)
      return;
    }
    if (m < trap) trap = m;
    dx = zx - px; dy = zy - py;
    if (dx < 1e-12 && dx > -1e-12 && dy < 1e-12 && dy > -1e-12) { _ld = floorLd; _tr = trap; _it = i; return; }   // the orbit closed: inside
    if (++pc === pn) { pc = 0; pn += pn; px = zx; py = zy; }
  }
  // out of iterations: inside, as far as anyone can tell
  _ld = floorLd; _tr = trap; _it = maxIter;
}

function newTile(cx, cy, h, rot, maxIter) {
  var bw = Math.ceil(2 * MARGIN * QUAL * G.w), bh = Math.ceil(2 * MARGIN * QUAL * G.h), n = bw * bh;
  return {
    cx: cx, cy: cy, h: h, ax: h * G.asp, rot: rot, c: Math.cos(rot), s: Math.sin(rot),
    bw: bw, bh: bh, ld: new Float32Array(n), tr: new Float32Array(n), it: new Float32Array(n), gx: new Float32Array(n), gy: new Float32Array(n),
    floorLd: Math.log2(2 * h / bh) - 2,      // a quarter of a sample: nearer than that is "on the set"
    hist: new Uint32Array(128), cdf: new Float32Array(CN + 2), maxIter: maxIter, next: 0, done: false, anchor: false,
    p98: 0, inside: 0, near: 0, bestX: cx, bestY: cy
  };
}

// compute samples until the tile is done or the clock passes `until`
function buildSome(T, until) {
  var bw = T.bw, bh = T.bh, n = bw * bh, i = T.next, mi = T.maxIter, fl = T.floorLd;
  var c = T.c, s = T.s, ax = T.ax, h = T.h;
  while (i < n) {
    var stop = Math.min(n, i + 24);
    for (; i < stop; i++) {
      var u = ((i % bw + 0.5) / bw * 2 - 1) * ax, v = (((i / bw) | 0) + 0.5) / bh * 2 * h - h;
      iterate(T.cx + u * c - v * s, T.cy + u * s + v * c, mi, fl);
      T.ld[i] = _ld; T.tr[i] = _tr; T.it[i] = Math.log2((_it > 0 ? _it : 0) + 1);
      if (_tr < 0 && _it < mi) T.hist[(Math.log2(_it + 1) * 8) | 0]++;
    }
    if (performance.now() > until) break;
  }
  T.next = i;
  if (i >= n) finishTile(T);
}

// rank of each escape time among the tile's escaped samples (0 fastest .. 1 slowest)
function buildCdf(T) {
  var cdf = T.cdf, it = T.it, tr = T.tr, n = T.bw * T.bh, i, q, tot = 0, acc = 0;
  for (q = 0; q < CN + 2; q++) cdf[q] = 0;
  for (i = 0; i < n; i++) if (tr[i] < 0) { q = (it[i] * CB) | 0; cdf[q < CN ? q + 1 : CN + 1]++; tot++; }
  if (!tot) tot = 1;
  for (q = 1; q < CN + 2; q++) { acc += cdf[q]; cdf[q] = acc / tot; }
  // spread of the middle 90%, in octaves of iterations: near zero means a flat picture
  var lo = 0, hi = CN;
  while (lo < CN && cdf[lo + 1] < 0.05) lo++;
  while (hi > lo && cdf[hi] > 0.95) hi--;
  T.spread = (hi - lo) / CB;
}

function finishTile(T) {
  var bw = T.bw, bh = T.bh, ld = T.ld, tr = T.tr, gx = T.gx, gy = T.gy, x, y, i, n = bw * bh;
  // slope of the height field (log distance), per sample row (x corrected for the cell's shape)
  var kx = (2 * T.h / bh) / (2 * T.ax / bw);
  for (y = 0; y < bh; y++) {
    for (x = 0; x < bw; x++) {
      i = y * bw + x;
      gx[i] = ((x < bw - 1 ? ld[i + 1] : ld[i]) - (x > 0 ? ld[i - 1] : ld[i])) * 0.5 * kx;
      gy[i] = ((y < bh - 1 ? ld[i + bw] : ld[i]) - (y > 0 ? ld[i - bw] : ld[i])) * 0.5;
    }
  }
  // how deep the escapes ran (sets the next tile's iteration cap)
  var tot = 0, acc = 0, q;
  for (q = 0; q < 128; q++) tot += T.hist[q];
  buildCdf(T);
  for (q = 0; q < 128 && acc < tot * 0.98; q++) acc += T.hist[q];
  T.p98 = Math.pow(2, q / 8);
  // autopilot: the block near the middle with the most shoreline, that is not a lake.
  // "near" is 1 on the set and 0 six octaves of distance out, measured at the scale this
  // tile will be looked at.
  var cell = Math.log2(2 * T.h / bh) + 0.5;
  var NB = 14, best = -1e9, bx = bw / 2, by = bh / 2, ins = 0, nearAll = 0;
  var sw = Math.max(2, (bw * 0.5 / NB) | 0), sh = Math.max(2, (bh * 0.5 / NB) | 0);
  var it = T.it, itLo = 1e9, itHi = 0;
  for (i = 0; i < n; i += 3) {
    if (tr[i] >= 0) ins++; else { if (it[i] < itLo) itLo = it[i]; if (it[i] > itHi) itHi = it[i]; }
    nearAll += clamp(1 - (ld[i] - cell) / 5.5, 0, 1);
  }
  itHi = Math.min(itHi, Math.log2(T.p98 + 1)); var itSpan = Math.max(1e-6, itHi - itLo);
  T.inside = ins / (n / 3); T.near = nearAll / (n / 3);
  for (var qy = 0; qy < NB; qy++) {
    for (var qx = 0; qx < NB; qx++) {
      var x0 = ((bw * 0.25) | 0) + qx * sw, y0 = ((bh * 0.25) | 0) + qy * sh, sum = 0, cross = 0, bi = 0, cnt = 0, deep = 0;
      for (y = y0; y < y0 + sh; y++) {
        for (x = x0; x < x0 + sw; x++) {
          i = y * bw + x; cnt++;
          if (tr[i] >= 0) bi++; else deep += it[i];
          var on = ld[i] - cell < 1.6;       // within three cells of the set
          if (on) sum++;
          if (on !== (ld[i + 1] - cell < 1.6)) cross++;
          if (on !== (ld[i + bw] - cell < 1.6)) cross++;
        }
      }
      deep = bi < cnt ? clamp((deep / (cnt - bi) - itLo) / itSpan, 0, 1) : 0;
      sum /= cnt; bi /= cnt; cross /= cnt;
      var rx = (qx + 0.5) / NB * 2 - 1, ry = (qy + 0.5) / NB * 2 - 1;
      // many shorelines (a hub, a spiral, a string of buds), about a third of it set, deep
      // escapes (close to a small copy of the whole), no big lake
      var sc = ((cross > 0.3 ? 0.3 : cross) / 0.3 + 0.5 * (1 - Math.abs(sum - 0.35) / 0.65) + 0.9 * deep) * (1 - 1.8 * Math.max(0, bi - 0.06)) * (1 - 0.25 * (rx * rx + ry * ry));
      if (sc > best) { best = sc; bx = x0 + sw / 2; by = y0 + sh / 2; }
    }
  }
  var uu = (bx / bw * 2 - 1) * T.ax, vv = (by / bh * 2 - 1) * T.h;
  T.bestX = T.cx + uu * T.c - vv * T.s; T.bestY = T.cy + uu * T.s + vv * T.c;
  T.done = true;
  stat.tiles++;
}

// ---- scenes --------------------------------------------------------------------------
function newScene(k) {
  var portrait = G.asp < 1;
  var s0 = portrait ? Math.max(1.5, 1.3 / G.asp) : Math.max(1.3, 1.5 / G.asp);
  var d = DIVES[k % DIVES.length];
  var sc = {
    cx: -0.7, cy: 0, s: s0, s0: s0, rot: portrait ? Math.PI / 2 : 0,
    tx: d[0], ty: d[1], A: null, P: null, B: null, age: 0, bored: 0, autoAt: 0, steered: false, bottom: 0, dive: k, cdf: null, end: d[2]
  };
  sc.B = newTile(sc.cx, sc.cy, s0 * MARGIN, sc.rot, 200);
  sc.B.anchor = true;
  return sc;
}

function hMin(T) { return 1.0e-14 * T.bh; }   // below this the samples are a few ulps apart

function nextDive() {
  if (S.next) return;
  var k;
  do { k = (Math.random() * DIVES.length) | 0; } while (k === S.cur.dive);
  S.next = newScene(k);
  stat.dives++;
}

function startAhead(sc) {
  var A = sc.A, h = A.h / 2;
  if (h < hMin(A)) return;
  var mi = clamp(Math.round(A.p98 * 1.7 + 260), 260, 4000);
  sc.B = newTile(sc.tx, sc.ty, h, sc.rot + ROT_RATE * 2, mi);
}

function startAnchor(sc) {
  var A = sc.A;
  var h = Math.max(sc.s * MARGIN * 0.85, hMin(A));
  sc.B = newTile(sc.cx, sc.cy, h, sc.rot + ROT_RATE, clamp(Math.round(A.p98 * 1.7 + 260), 260, 4000));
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

function stepScene(sc, dt, live) {
  sc.age += dt;
  sc.rot += ROT_RATE * dt;
  var A = sc.A, B = sc.B;
  if (!A) return;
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
  if (!live) return;
  // tiles
  if (B && B.done && (B.anchor || sc.s <= B.h / MARGIN)) { swapIn(sc); A = sc.A; B = null; }
  if (!B) {
    if (!pointer.down && (uncovered(sc, A) > 0.3 || sc.s > A.h / MARGIN * 1.2)) startAnchor(sc);
    else startAhead(sc);
    B = sc.B;
  } else if (!B.done && !pointer.down && uncovered(sc, A) > 0.3 && uncovered(sc, B) > 0.6) {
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

// cell (i, j) -> sample coordinates in tile T: f = o + i * di + j * dj
function mapTile(sc, T, M) {
  var k = 2 * sc.s / (G.h * G.ch), cv = Math.cos(sc.rot), sv = Math.sin(sc.rot);
  var dcx = sc.cx - T.cx, dcy = sc.cy - T.cy;
  function at(i, j, out) {
    var lu = (i + 0.5 - G.w / 2) * G.cw * k, lv = (j + 0.5 - G.h / 2) * G.ch * k;
    var ox = dcx + lu * cv - lv * sv, oy = dcy + lu * sv + lv * cv;
    out[0] = ((ox * T.c + oy * T.s) / T.ax + 1) * T.bw / 2 - 0.5;
    out[1] = ((-ox * T.s + oy * T.c) / T.h + 1) * T.bh / 2 - 0.5;
  }
  var o = [0, 0], a = [0, 0], b = [0, 0];
  at(0, 0, o); at(1, 0, a); at(0, 1, b);
  M.ox = o[0]; M.oy = o[1]; M.ix = a[0] - o[0]; M.iy = a[1] - o[1]; M.jx = b[0] - o[0]; M.jy = b[1] - o[1];
  // the light, turned into the tile's frame; slopes per sample -> per cell
  var la = S.time * 0.11 + 2.2 + sc.rot - T.rot;
  M.lx = Math.cos(la); M.ly = Math.sin(la);
  M.gs = (T.bh * sc.s) / (T.h * G.h);
  M.cell = Math.log2(2 * sc.s / G.h);
  M.T = T; M.cdf = sc.cdf;
}

var MA = {}, MP = {};
var _c = 0, _r = 0, _g = 0, _b = 0;
var CH = [];
for (var ci = 0; ci < NR; ci++) CH[ci] = RAMP[ci];

function shade(M, fi, fj, palShift) {
  var T = M.T, bw = T.bw, ld = T.ld;
  var i0 = fi | 0, j0 = fj | 0, tx = fi - i0, ty = fj - j0, q = j0 * bw + i0;
  var a = 1 - tx, b = 1 - ty, w00 = a * b, w10 = tx * b, w01 = a * ty, w11 = tx * ty;
  var qn = q + (tx > 0.5 ? 1 : 0) + (ty > 0.5 ? bw : 0);
  var p, v, lum, tr = T.tr[qn];
  if (tr >= 0) {
    // a lake (inside the set): rings woven from how close the orbit came to zero
    tr = -Math.log2(tr + 1e-30) * 0.5;
    v = tr * 0.9 + palShift * 4; v -= Math.floor(v); v = v < 0.5 ? v * 2 : 2 - v * 2;
    p = ((((tr * 0.045 + palShift + 0.45) * PAL_N) | 0) & (PAL_N - 1)) * 3;
    lum = 0.34 + 0.42 * v;
    _c = (NR - 20 + v * 15) | 0;
    _r = 14 + PAL[p] * lum; _g = 12 + PAL[p + 1] * lum; _b = 26 + PAL[p + 2] * lum;
    return;
  }
  var it = T.it;
  var e = (it[q] * w00 + it[q + 1] * w10 + it[q + bw] * w01 + it[q + bw + 1] * w11) * CB;
  var ei = e | 0, cdf = M.cdf, rk;
  if (ei >= CN) rk = 1; else { rk = cdf[ei]; rk += (cdf[ei + 1] - rk) * (e - ei); }      // 0 fast escape .. 1 on the set
  var gx = (T.gx[q] * w00 + T.gx[q + 1] * w10 + T.gx[q + bw] * w01 + T.gx[q + bw + 1] * w11) * M.gs;
  var gy = (T.gy[q] * w00 + T.gy[q + 1] * w10 + T.gy[q + bw] * w01 + T.gy[q + bw + 1] * w11) * M.gs;
  var len = Math.sqrt(gx * gx + gy * gy), d = (gx * M.lx + gy * M.ly) / (len + 0.04);
  var lit = 0.5 + 0.5 * d;                      // 0 shadow .. 1 facing the light
  var band = rk * 9 - palShift * 6; band -= Math.floor(band); band = band < 0.5 ? band * 2 : 2 - band * 2;
  // heavy letters for the slow escapes and the lit side of the ridges, punctuation for the fast ones
  var rk2 = rk * rk;
  v = 0.01 + 0.7 * rk2 * rk + lit * (0.05 + 0.16 * rk) + 0.1 * band;
  if (v > 1) v = 1;
  _c = (v * (NR - 0.01)) | 0;
  p = ((((rk * 1.25 + palShift) * PAL_N) | 0) & (PAL_N - 1)) * 3;
  lum = 0.36 + 0.26 * lit + 0.1 * band + 0.5 * rk2;
  // the slowest escapes (the set's own filaments) burn towards white
  var wh = rk > 0.86 ? (rk - 0.86) / 0.14 : 0; wh = wh * wh * 0.8;
  var kq = lum * (1 - wh), wq = 255 * wh * (0.6 + 0.4 * lit);
  _r = PAL[p] * kq + wq; _g = PAL[p + 1] * kq + wq * 0.97; _b = PAL[p + 2] * kq + wq * 0.9;
  if (_r > 255) _r = 255; if (_g > 255) _g = 255; if (_b > 255) _b = 255;
}

// draw the cells of scene sc whose dissolve hash lies in [lo, hi)
function paint(sc, lo, hi) {
  var A = sc.A, P = sc.P, W = G.w, H = G.h, hash = G.hash;
  mapTile(sc, A, MA); if (P) mapTile(sc, P, MP);
  var aw = A.bw - 1.001, ah = A.bh - 1.001, pw = P ? P.bw - 1.001 : 0, ph = P ? P.bh - 1.001 : 0;
  var shift = S.time * 0.035 + sc.dive * 0.37;
  var all = lo <= 0 && hi >= 1;
  for (var j = 0; j < H; j++) {
    var fi = MA.ox + j * MA.jx, fj = MA.oy + j * MA.jy, row = j * W;
    for (var i = 0; i < W; i++, fi += MA.ix, fj += MA.iy) {
      if (!all) { var hv = hash[row + i]; if (hv < lo || hv >= hi) continue; }
      if (fi >= 0 && fj >= 0 && fi < aw && fj < ah) shade(MA, fi, fj, shift);
      else {
        var gi = P ? MP.ox + i * MP.ix + j * MP.jx : -1, gj = P ? MP.oy + i * MP.iy + j * MP.jy : -1;
        if (gi >= 0 && gj >= 0 && gi < pw && gj < ph) shade(MP, gi, gj, shift);
        else {
          // not computed yet (a fast steer): faint dots until the next tile lands
          drawChar(((i + j) & 1) ? '.' : ':', i, j, 62, 70, 104, 1);
          continue;
        }
      }
      drawChar(CH[_c], i, j, _r | 0, _g | 0, _b | 0, 1);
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
  if (pointer.down && free) {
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
function buildGrid() {
  var W = state.COLS, H = state.ROWS, n = W * H, hash = new Float32Array(n);
  for (var i = 0; i < n; i++) {
    var x = i % W, y = (i / W) | 0;
    var h = Math.imul(x ^ Math.imul(y, 0x27d4eb2d), 0x85ebca6b); h ^= h >>> 15; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 13;
    hash[i] = (h >>> 0) / 4294967296;
  }
  return { w: W, h: H, cw: state.CHAR_W, ch: state.CHAR_H, asp: (W * state.CHAR_W) / (H * state.CHAR_H), hash: hash };
}

function initFractaldive() {
  state.GLYPH_WEIGHT = WEIGHT;
  if (state.FONT_SCALE !== FONT_K) { state.FONT_SCALE = FONT_K; resize(); }
  G = buildGrid();
  var k = (Math.random() * DIVES.length) | 0;
  S = { cur: null, old: null, next: null, fade: 1, time: 0, lastT: state.time };
  S.cur = newScene(k);
  buildSome(S.cur.B, Infinity);       // the first tile is shallow: a few ms
  swapIn(S.cur);
  dragging = false; pinch0 = 0;
  listen(true);
  // test hook (screenshot harness): stats, and run(sec) fast-forwards the dive without painting
  window.__fractaldive = function () {
    var c = S && S.cur;
    return c && {
      cols: G.w, rows: G.h, depth: +Math.log2(c.s0 / c.s).toFixed(2), s: c.s, cx: c.cx, cy: c.cy, speed: speed,
      maxIter: c.A.maxIter, inside: +c.A.inside.toFixed(3), spread: +c.A.spread.toFixed(2), dive: c.dive, bored: c.bored, samples: c.A.bw * c.A.bh, building: !!(c.B && !c.B.done),
      frameMs: +stat.frame.toFixed(2), paintMs: +stat.paint.toFixed(2), buildMs: +stat.build.toFixed(2), worstMs: +stat.worst.toFixed(2),
      holds: stat.holds, dives: stat.dives, tiles: stat.tiles, fade: S.fade
    };
  };
  window.__fractaldive.dive = function (k) { S.cur = newScene(k); S.old = null; S.next = null; S.fade = 1; buildSome(S.cur.B, Infinity); swapIn(S.cur); };
  window.__fractaldive.run = function (sec) { for (var q = Math.round(sec * 60); q > 0 && S; q--) tick(1 / 60, 1e9); };
}

function cleanupFractaldive() {
  state.GLYPH_WEIGHT = 0;
  if (state.FONT_SCALE !== 1) { state.FONT_SCALE = 1; resize(); }
  listen(false);
  G = null; S = null; speed = 1;
  delete window.__fractaldive;
}

// one step of the dive and of the tile builder (cap: ms the builder may spend)
function tick(dt, cap) {
  S.time += dt;
  stepScene(S.cur, dt, true);
  if (S.fade < 1) { S.fade += dt / 1.8; if (S.fade >= 1) { S.fade = 1; S.old = null; } }
  // a new dive's first tile comes first, then the tile ahead of the camera, which only has
  // to keep pace with the zoom (so a slow dive costs almost nothing per frame)
  var job = S.next ? S.next.B : S.cur.B;
  if (job && !job.done) {
    var want = 1;
    if (!S.next && !job.anchor) {
      var A = S.cur.A, oct = 1 - Math.log2(S.cur.s * MARGIN / (A.h / 2));   // 0 as A comes in .. 1 at the swap
      want = oct * 1.3 + 0.12;
    }
    if (job.next / (job.bw * job.bh) < want) buildSome(job, performance.now() + cap);
  }
  if (S.next && S.next.B.done) {
    var nx = S.next; S.next = null;
    swapIn(nx);
    S.old = S.cur; S.cur = nx; S.fade = 0;
  }
}

function renderFractaldive() {
  clearCanvas();
  if (!G || !S || G.w !== state.COLS || G.h !== state.ROWS || G.cw !== state.CHAR_W) initFractaldive();
  var t0 = performance.now();
  var now = state.time;
  if (now < S.lastT) S.lastT = now;
  var dt = Math.min(now - S.lastT, 0.1); S.lastT = now;

  input();
  var tb = performance.now();
  tick(dt, state.isMobile ? 4.5 : 6);
  var t1 = performance.now();

  buildPalette(S.time);
  if (S.old && S.fade < 1) {
    var f = S.fade * S.fade * (3 - 2 * S.fade);
    paint(S.old, f, 2);
    paint(S.cur, -1, f);
  } else paint(S.cur, -1, 2);

  var t2 = performance.now(), fr = t2 - t0;
  stat.frame += (fr - stat.frame) * 0.05; stat.paint += (t2 - t1 - stat.paint) * 0.05; stat.build += (t1 - tb - stat.build) * 0.05;
  if (fr > stat.worst) stat.worst = fr;
}

registerMode(MODE, { init: initFractaldive, render: renderFractaldive, cleanup: cleanupFractaldive });
