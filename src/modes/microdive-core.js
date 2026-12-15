// microdive-core: the Mandelbrot tile builder behind the microdive mode. Not a mode itself.
// It runs inside microdive.worker.js (and on the main thread only if a worker cannot start),
// so it touches no DOM and no engine state.
//
// A tile is a rectangle of samples of the plane. Building one leaves, per sample, a single
// packed Uint32 the painter can turn into a glyph and a colour with a table lookup:
//   escaped:  [ e:12 | nx:10 | ny:10 ]  e = log2(iterations + 1) * CB * 16 (escape time, fixed
//             point), (nx, ny) = the slope of the log-distance height field, normalised, signed
//   inside:   [ 0xFFF | t:20 ]          t = how close the orbit came to zero (the lakes' weave)
// plus the tile's statistics: the rank table of its escape times, how deep they ran, how much
// of it is lake, and the most interesting spot near the middle (for the autopilot).

export var CB = 18, CN = 14 * CB;   // escape-time histogram: CB bins per octave of log2(iterations)
export var INSIDE = 0xFFF;
var BAIL = 1e4;

function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }

// One point. Leaves: _ld = log2 of the distance to the set (escaped points), _tr = -1, or,
// for a point inside, the smallest |z|^2 on its orbit; _it = iterations.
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

// spec: { id, cx, cy, h, ax, rot, bw, bh, maxIter, gs }
export function newJob(spec) {
  var n = spec.bw * spec.bh;
  return {
    id: spec.id, spec: spec, c: Math.cos(spec.rot), s: Math.sin(spec.rot),
    ld: new Float32Array(n), tr: new Float32Array(n), it: new Float32Array(n),
    floorLd: Math.log2(2 * spec.h / spec.bh) - 2,      // a quarter of a sample: nearer than that is "on the set"
    hist: new Uint32Array(128), next: 0, ms: 0
  };
}

// compute samples until the tile is complete (returns true) or the clock passes `until`
export function buildSome(J, until) {
  var sp = J.spec, bw = sp.bw, bh = sp.bh, n = bw * bh, i = J.next, mi = sp.maxIter, fl = J.floorLd;
  var c = J.c, s = J.s, ax = sp.ax, h = sp.h, cx = sp.cx, cy = sp.cy, ld = J.ld, tr = J.tr, it = J.it, hist = J.hist;
  var t0 = performance.now();
  while (i < n) {
    var stop = Math.min(n, i + 32);
    for (; i < stop; i++) {
      var u = ((i % bw + 0.5) / bw * 2 - 1) * ax, v = (((i / bw) | 0) + 0.5) / bh * 2 * h - h;
      iterate(cx + u * c - v * s, cy + u * s + v * c, mi, fl);
      ld[i] = _ld; tr[i] = _tr; it[i] = Math.log2((_it > 0 ? _it : 0) + 1);
      if (_tr < 0 && _it < mi) hist[(Math.log2(_it + 1) * 8) | 0]++;
    }
    if (performance.now() > until) break;
  }
  J.next = i;
  J.ms += performance.now() - t0;
  return i >= n;
}

// statistics, the autopilot's pick, and the packed samples
export function finish(J) {
  var t0 = performance.now();
  var sp = J.spec, bw = sp.bw, bh = sp.bh, n = bw * bh, ld = J.ld, tr = J.tr, it = J.it, x, y, i, q;
  var R = { id: J.id, buf: new Uint32Array(n), cdf: new Float32Array(CN + 2), p98: 0, inside: 0, near: 0, spread: 0, bestX: sp.cx, bestY: sp.cy, ms: 0 };

  // rank of each escape time among the escaped samples (0 fastest .. 1 slowest)
  var cdf = R.cdf, tot = 0, acc = 0;
  for (i = 0; i < n; i++) if (tr[i] < 0) { q = (it[i] * CB) | 0; cdf[q < CN ? q + 1 : CN + 1]++; tot++; }
  if (!tot) tot = 1;
  for (q = 1; q < CN + 2; q++) { acc += cdf[q]; cdf[q] = acc / tot; }
  // spread of the middle 90%, in octaves of iterations: near zero means a flat picture
  var lo = 0, hi = CN;
  while (lo < CN && cdf[lo + 1] < 0.05) lo++;
  while (hi > lo && cdf[hi] > 0.95) hi--;
  R.spread = (hi - lo) / CB;

  // how deep the escapes ran (sets the next tile's iteration cap)
  tot = 0; acc = 0;
  for (q = 0; q < 128; q++) tot += J.hist[q];
  for (q = 0; q < 128 && acc < tot * 0.98; q++) acc += J.hist[q];
  R.p98 = Math.pow(2, q / 8);

  // autopilot: the block near the middle with the most shoreline, that is not a lake.
  // "near" is 1 on the set and 0 six octaves of distance out, measured at the scale this
  // tile will be looked at.
  var cell = Math.log2(2 * sp.h / bh) + 0.5;
  var NB = 14, best = -1e9, bx = bw / 2, by = bh / 2, ins = 0, nearAll = 0;
  var sw = Math.max(2, (bw * 0.5 / NB) | 0), sh = Math.max(2, (bh * 0.5 / NB) | 0);
  var itLo = 1e9, itHi = 0;
  for (i = 0; i < n; i += 3) {
    if (tr[i] >= 0) ins++; else { if (it[i] < itLo) itLo = it[i]; if (it[i] > itHi) itHi = it[i]; }
    nearAll += clamp(1 - (ld[i] - cell) / 5.5, 0, 1);
  }
  itHi = Math.min(itHi, Math.log2(R.p98 + 1)); var itSpan = Math.max(1e-6, itHi - itLo);
  R.inside = ins / (n / 3); R.near = nearAll / (n / 3);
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
  var uu = (bx / bw * 2 - 1) * sp.ax, vv = (by / bh * 2 - 1) * sp.h;
  R.bestX = sp.cx + uu * J.c - vv * J.s; R.bestY = sp.cy + uu * J.s + vv * J.c;

  // pack: escape time + the slope of the height field (log distance), x corrected for the
  // sample's shape and scaled to about one cell (gs samples per cell)
  var buf = R.buf, kx = (2 * sp.h / bh) / (2 * sp.ax / bw) * 0.5 * sp.gs, ky = 0.5 * sp.gs, t, gx, gy, k, e;
  for (y = 0; y < bh; y++) {
    for (x = 0; x < bw; x++) {
      i = y * bw + x; t = tr[i];
      if (t >= 0) {
        t = (-Math.log2(t + 1e-30) * 0.5 + 1) * 2048;
        buf[i] = (0xFFF00000 | (t < 0 ? 0 : t > 0xFFFFF ? 0xFFFFF : t | 0)) >>> 0;
        continue;
      }
      gx = ((x < bw - 1 ? ld[i + 1] : ld[i]) - (x > 0 ? ld[i - 1] : ld[i])) * kx;
      gy = ((y < bh - 1 ? ld[i + bw] : ld[i]) - (y > 0 ? ld[i - bw] : ld[i])) * ky;
      k = 511 / (Math.sqrt(gx * gx + gy * gy) + 0.04);
      e = (it[i] * CB * 16) | 0; if (e > 0xFFE) e = 0xFFE;
      buf[i] = ((e << 20) | ((Math.round(gx * k) & 0x3FF) << 10) | (Math.round(gy * k) & 0x3FF)) >>> 0;
    }
  }
  R.ms = J.ms + performance.now() - t0;
  return R;
}
