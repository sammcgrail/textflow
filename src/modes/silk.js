import { clearCanvas, drawChar } from '../core/draw.js';
import { pointer } from '../core/pointer.js';
import { registerMode } from '../core/registry.js';
import { state } from '../core/state.js';
import { resize } from '../core/canvas.js';

// silk: a bolt of shot silk hung from a rail, drawn entirely in characters.
//
// A verlet cloth (about 2,000 particles: structural, shear and bend links) hangs from rings and
// billows in a wind made of a slow breath plus travelling ripples. Every frame the particles
// are turned into camera space, a cubic B-spline surface is rebuilt through them on a finer
// grid (finer than the character cells, so no cell is missed), and each sample is dropped into
// its cell through a depth buffer. Each covered cell is then lit once: the surface normal gives
// diffuse light, a sheen and a fold-valley shade, and that brightness picks the letter from a
// density ramp ('$' is the brightest, ',' the darkest). The colour is a two-tone "shot" silk:
// warp and weft are different hues, so the cloth changes colour with the viewing angle, and the
// hue drifts down the length of it. Edges and fold overlaps get line glyphs ( | / \ - _ ).
// The wall behind, the cloth's shadow on it, the rail, the rings and the wind streaks are
// characters too. Nothing is drawn but glyphs on the grid.
//
// drag: take hold of the cloth (pull hard and it tears off its rings, which reel it back).
// tap: a ripple runs out through the cloth from that point.   pinch / wheel: zoom.
// mouse move: brush it with the back of a hand.

var MODE = 'silk';
var FONT_K = 0.62, WEIGHT = 0.1, GAIN = 1.3;
var CAM_D = 3.2;
var SUB_DT = 1 / 120, ITER = 5;
var GRAV = 3.4;
var POP = 1.3;                // a ring lets go when hand-to-ring is this much longer than the cloth between them
var RIP_V = 1.25, RIP_W = 0.13, RIP_LIFE = 1.7;   // tap ripple: speed and half-width in cloth units, seconds
var RAMP = '$QB%8&0#@oauenjzt[]{}<>rcvx+=1il!;:,';
var WALL = '     ..,,::;;~';
var C_PIPE = 124, C_DASH = 45, C_SL = 47, C_BS = 92, C_UNDER = 95, C_LP = 40, C_RP = 41;

var S = null;                // simulation
var L = null;                // layout (what the sim was built for)
var F = null;                // fine surface (spline samples)
var C = null;                // cell buffers
var cam = { c: 1, s: 0, yaw: 0, kx: 1, ky: 1, ox: 0, oy: 0, oyc: 0, z: 1 };
var streaks = null;
var perf = { ms: 0, sim: 0, surf: 0, shade: 0, chars: 0, cloth: 0 };
var ptr = { was: false, px: 0, py: 0, has: false };
var userZoom = 1, zoomIdle = 0, pinch0 = 0, pinchZ0 = 1, pinchUntil = 0, listening = false;

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function codes(s) {
  var a = new Uint8Array(s.length);
  for (var i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) === 32 ? 0 : s.charCodeAt(i);
  return a;
}
var RAMP_C = codes(RAMP), WALL_C = codes(WALL);
var CH = [];
for (var ci = 0; ci < 128; ci++) CH[ci] = String.fromCharCode(ci);

// ---- tables -------------------------------------------------------------------------------
// brightness 0..1 -> glyph
var LUM = new Uint8Array(1025);
for (var li = 0; li <= 1024; li++) {
  var lq = (Math.pow(1 - li / 1024, 1.25) * RAMP.length) | 0;
  LUM[li] = RAMP_C[lq < 0 ? 0 : lq > RAMP.length - 1 ? RAMP.length - 1 : lq];
}
// sine, 1024 steps a turn
var SIN = new Float32Array(1024);
for (var si = 0; si < 1024; si++) SIN[si] = Math.sin(si / 1024 * Math.PI * 2);
var SK = 1024 / (Math.PI * 2);
function sn(x) { return SIN[((x * SK) | 0) & 1023]; }
// the two threads' colour wheels (warp: deep and saturated; weft: lighter), 256 steps a turn
var HA = new Float32Array(768), HB = new Float32Array(768);
(function () {
  function hsl(h, s, l, out, o) {
    h = ((h % 360) + 360) % 360 / 60;
    var c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(h % 2 - 1)), m = l - c / 2;
    var r = 0, g = 0, b = 0;
    if (h < 1) { r = c; g = x; } else if (h < 2) { r = x; g = c; } else if (h < 3) { g = c; b = x; }
    else if (h < 4) { g = x; b = c; } else if (h < 5) { r = x; b = c; } else { r = c; b = x; }
    out[o] = r + m; out[o + 1] = g + m; out[o + 2] = b + m;
  }
  for (var i = 0; i < 256; i++) { hsl(i * 360 / 256, 0.92, 0.52, HA, i * 3); hsl(i * 360 / 256, 0.95, 0.62, HB, i * 3); }
})();
// sheen: (n.h)^p
var SPEC = new Float32Array(257), SOFT = new Float32Array(257);
for (var pi0 = 0; pi0 <= 256; pi0++) { SPEC[pi0] = Math.pow(pi0 / 256, 38); SOFT[pi0] = Math.pow(pi0 / 256, 7); }

// the key light (up, left, in front) and its half vector with a straight-on eye
var LX = -0.4141, LY = 0.5981, LZ = 0.6901;
var HX = LX, HY = LY, HZ = LZ + 1;
(function () { var m = Math.hypot(HX, HY, HZ); HX /= m; HY /= m; HZ /= m; })();

// ---- layout -----------------------------------------------------------------------------
function layout() {
  var cv = state.canvas;
  var r = cv.getBoundingClientRect();
  var cw = r.width, ch = r.height;
  if (cw < 2 || ch < 2) return null;
  var aspect = cw / ch;
  var top = 1 - 2 * state.NAV_H / ch;          // world y of the first visible row
  var railY = top - 0.15;
  var bottomY = -0.74;
  var Hc = railY - bottomY;
  var span = Math.min(2 * aspect * 0.69, Hc * 1.5);   // rail length the cloth hangs from
  var Wc = span / 0.8;                               // the cloth is wider than the rail: pleats
  var total = cw < 700 ? 2000 : 2400;
  var nx = Math.round(Math.sqrt(total * Wc / Hc));
  nx = clamp(nx, 24, 72);
  var ny = clamp(Math.round(total / nx), 24, 72);
  return { cw: cw, ch: ch, aspect: aspect, railY: railY, Hc: Hc, Wc: Wc, span: span,
    nx: nx, ny: ny, cols: state.COLS, rows: state.ROWS, navH: state.NAV_H, charW: state.CHAR_W };
}

// ---- simulation -------------------------------------------------------------------------
function newSim(l) {
  var nx = l.nx, ny = l.ny, n = nx * ny;
  var s = {
    nx: nx, ny: ny, n: n,
    p: new Float32Array(n * 4), q: new Float32Array(n * 4),    // position, previous position
    inv: new Float32Array(n), nrm: new Float32Array(n * 3),
    vx: new Float32Array(n), vy: new Float32Array(n), vz: new Float32Array(n),   // camera space
    sx: new Float32Array(n), sy: new Float32Array(n), zv: new Float32Array(n),   // cell coords, view depth
    ca: null, cb: null, cr: null, cs: null, nc: 0,
    pins: [], grab: -1, grabZ: 0, tx: 0, ty: 0, tz: 0, rips: [],
    t: 0, acc: 0, lastT: state.time, gustZ: 0, gustX: 0, wind: 0, windX: 0
  };
  var dx = l.Wc / (nx - 1), dy = l.Hc / (ny - 1);
  var k = l.span / l.Wc;
  var nPins = Math.max(5, Math.round(nx / 6));
  for (var j = 0; j < ny; j++) for (var i = 0; i < nx; i++) {
    var o = (j * nx + i) * 4;
    var u = i / (nx - 1);
    var x = (u - 0.5) * l.Wc * k;
    var z = 0.07 * Math.sin(u * Math.PI * (nPins - 1)) * (0.4 + 0.6 * j / ny) + 0.01 * Math.sin(i * 1.7 + j * 0.9);
    s.p[o] = s.q[o] = x; s.p[o + 1] = s.q[o + 1] = l.railY - j * dy; s.p[o + 2] = s.q[o + 2] = z;
    s.inv[j * nx + i] = 1;
  }
  for (var pi = 0; pi < nPins; pi++) {
    var col = Math.round(pi * (nx - 1) / (nPins - 1));
    s.pins.push({ i: col, x: s.p[col * 4], y: l.railY, z: 0, free: 0, reel: false });
    s.inv[col] = 0; s.p[col * 4 + 2] = s.q[col * 4 + 2] = 0;
  }
  // constraints: structural, shear, bend
  var ca = [], cb = [], cr = [], cs = [];
  function add(a, b, rest, st) { ca.push(a); cb.push(b); cr.push(rest); cs.push(st); }
  var dg = Math.sqrt(dx * dx + dy * dy);
  for (j = 0; j < ny; j++) for (i = 0; i < nx; i++) {
    var a = j * nx + i;
    if (i + 1 < nx) add(a, a + 1, dx, 1);
    if (j + 1 < ny) add(a, a + nx, dy, 1);
    if (i + 1 < nx && j + 1 < ny) { add(a, a + nx + 1, dg, 0.55); add(a + 1, a + nx, dg, 0.55); }
    if (i + 2 < nx) add(a, a + 2, dx * 2, 0.3);
    if (j + 2 < ny) add(a, a + 2 * nx, dy * 2, 0.3);
  }
  s.ca = new Int32Array(ca); s.cb = new Int32Array(cb); s.cr = new Float32Array(cr); s.cs = new Float32Array(cs);
  s.nc = ca.length; s.dx = dx; s.dy = dy;
  return s;
}

function normals(s) {
  var nx = s.nx, ny = s.ny, p = s.p, nr = s.nrm;
  for (var j = 0; j < ny; j++) {
    var ju = j > 0 ? j - 1 : j, jd = j < ny - 1 ? j + 1 : j;
    for (var i = 0; i < nx; i++) {
      var il = i > 0 ? i - 1 : i, ir = i < nx - 1 ? i + 1 : i;
      var a = (j * nx + il) * 4, b = (j * nx + ir) * 4, c = (jd * nx + i) * 4, d = (ju * nx + i) * 4;
      var ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
      var vx = p[d] - p[c], vy = p[d + 1] - p[c + 1], vz = p[d + 2] - p[c + 2];
      var x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
      var m = 1 / (Math.sqrt(x * x + y * y + z * z) + 1e-9);
      var o = (j * nx + i) * 3;
      nr[o] = x * m; nr[o + 1] = y * m; nr[o + 2] = z * m;
    }
  }
}

function substep(s, canPop) {
  var nx = s.nx, ny = s.ny, p = s.p, q = s.q, inv = s.inv, nr = s.nrm, t = s.t;
  var g = GRAV * SUB_DT * SUB_DT, dt2 = SUB_DT * SUB_DT;
  // the wind: a slow breath through the room plus travelling ripples, and whatever the hand added
  var wz0 = 0.95 * Math.sin(t * 0.47) + 0.6 * Math.sin(t * 0.21 + 1.3) + s.gustZ;
  var wx0 = 0.3 * Math.sin(t * 0.33 + 2.0) + s.gustX;
  s.wind = wz0; s.windX = wx0;
  var rips = s.rips, nr0 = rips.length, k, r;
  for (var j = 0; j < ny; j++) for (var i0 = 0; i0 < nx; i0++) {
    var i = j * nx + i0;
    if (inv[i] === 0) continue;
    var o = i * 4, o3 = i * 3;
    var x = p[o], y = p[o + 1], z = p[o + 2];
    var wz = wz0 + 1.0 * Math.sin(x * 2.3 + y * 1.6 - t * 1.9) + 0.6 * Math.sin(y * 4.1 + t * 2.7 + x);
    var wx = wx0 + 0.4 * Math.sin(y * 2.2 + t * 1.1);
    var nd = (nr[o3] * wx + nr[o3 + 2] * wz) * 1.25 * dt2;
    var vx = (x - q[o]) * 0.992, vy = (y - q[o + 1]) * 0.992, vz = (z - q[o + 2]) * 0.992;
    q[o] = x; q[o + 1] = y; q[o + 2] = z;
    x += vx + nr[o3] * nd; y += vy + nr[o3 + 1] * nd - g; z += vz + nr[o3 + 2] * nd;
    // a tap's ripple: a crest and a trough running out from where the finger landed
    for (k = 0; k < nr0; k++) {
      r = rips[k];
      var rx1 = (i0 - r.i) * s.dx, ry1 = (j - r.j) * s.dy, d = Math.sqrt(rx1 * rx1 + ry1 * ry1);
      var ph = (d - RIP_V * r.age) / RIP_W;
      if (ph > -1 && ph < 1) {
        var e = 1 - ph * ph;
        z += r.amp * Math.sin(ph * Math.PI) * e * Math.exp(-r.age * 1.6) / (1 + d * 1.5) * dt2;
      }
    }
    if (y < -1.45) { y = -1.45; x -= vx * 0.5; z -= vz * 0.5; }   // the floor, just out of frame
    if (z > 1.6) z = 1.6; else if (z < -2.2) z = -2.2;
    p[o] = x; p[o + 1] = y; p[o + 2] = z;
  }
  for (k = nr0 - 1; k >= 0; k--) { rips[k].age += SUB_DT; if (rips[k].age > RIP_LIFE) rips.splice(k, 1); }
  // the hand
  if (s.grab >= 0) {
    var go = s.grab * 4;
    var ex = s.tx - p[go], ey = s.ty - p[go + 1], ez = s.tz - p[go + 2];
    var el = Math.sqrt(ex * ex + ey * ey + ez * ez), mx = 0.05;
    var f = el > mx ? mx / el : 1;
    p[go] += ex * f; p[go + 1] += ey * f; p[go + 2] += ez * f;
    q[go] = p[go]; q[go + 1] = p[go + 1]; q[go + 2] = p[go + 2];
  }
  // rings reeling a torn corner back to the rail
  for (k = 0; k < s.pins.length; k++) {
    var pn = s.pins[k];
    if (!pn.reel) continue;
    var po = pn.i * 4;
    var rx = pn.x - p[po], ry = pn.y - p[po + 1], rz = pn.z - p[po + 2];
    var rl = Math.sqrt(rx * rx + ry * ry + rz * rz), sp = 2.6 * SUB_DT;
    if (rl <= sp) { p[po] = pn.x; p[po + 1] = pn.y; p[po + 2] = pn.z; pn.reel = false; }
    else { p[po] += rx / rl * sp; p[po + 1] += ry / rl * sp; p[po + 2] += rz / rl * sp; }
    q[po] = p[po]; q[po + 1] = p[po + 1]; q[po + 2] = p[po + 2];
  }
  var ca = s.ca, cb = s.cb, cr = s.cr, cs = s.cs, nc = s.nc;
  for (var it = 0; it < ITER; it++) {
    for (var c = 0; c < nc; c++) {
      var a = ca[c], b = cb[c], wa = inv[a], wb = inv[b], ws = wa + wb;
      if (ws === 0) continue;
      var ao = a * 4, bo = b * 4;
      var dx = p[bo] - p[ao], dy = p[bo + 1] - p[ao + 1], dz = p[bo + 2] - p[ao + 2];
      var len = Math.sqrt(dx * dx + dy * dy + dz * dz) + 1e-9;
      var df = (len - cr[c]) / len * cs[c] / ws;
      dx *= df; dy *= df; dz *= df;
      p[ao] += dx * wa; p[ao + 1] += dy * wa; p[ao + 2] += dz * wa;
      p[bo] -= dx * wb; p[bo + 1] -= dy * wb; p[bo + 2] -= dz * wb;
    }
  }
  // pull the cloth taut between the hand and a ring, and that ring lets go
  if (canPop && s.grab >= 0) {
    var gi = s.grab % nx, gj = (s.grab / nx) | 0, g4 = s.grab * 4;
    for (k = 0; k < s.pins.length; k++) {
      pn = s.pins[k];
      if (pn.free > 0 || pn.reel || pn.i === s.grab) continue;
      var rx0 = (gi - pn.i) * s.dx, ry0 = gj * s.dy, rest2 = rx0 * rx0 + ry0 * ry0;
      var a0 = pn.i * 4;
      var sx = p[g4] - p[a0], sy = p[g4 + 1] - p[a0 + 1], sz = p[g4 + 2] - p[a0 + 2];
      if (sx * sx + sy * sy + sz * sz > rest2 * POP * POP) { pn.free = 2.6; inv[pn.i] = 1; }
    }
  }
}

function stepSim(s, dt) {
  s.acc += Math.min(dt, 0.07);
  var steps = 0;
  normals(s);
  while (s.acc >= SUB_DT && steps < 5) {
    s.t += SUB_DT; s.acc -= SUB_DT; steps++;
    substep(s, true);
  }
  if (s.acc > SUB_DT) s.acc = 0;
  s.gustZ *= Math.pow(0.25, dt); s.gustX *= Math.pow(0.25, dt);
  for (var k = 0; k < s.pins.length; k++) {
    var pn = s.pins[k];
    if (pn.free > 0 && s.grab < 0) {
      pn.free -= dt;
      if (pn.free <= 0) { pn.free = 0; pn.reel = true; s.inv[pn.i] = 0; }
    }
  }
}

// ---- camera -------------------------------------------------------------------------------
// world -> camera space (a slow yaw about the vertical) -> cell coordinates. The zoom scales the
// picture about the middle of the cloth.
function setCamera(l, t) {
  cam.yaw = 0.15 * Math.sin(t * 0.17) + 0.05 * Math.sin(t * 0.41);
  cam.c = Math.cos(cam.yaw); cam.s = Math.sin(cam.yaw);
  cam.z = userZoom;
  cam.kx = CAM_D * 0.5 * l.ch / state.CHAR_W; cam.ky = CAM_D * 0.5 * l.ch / state.CHAR_H;
  cam.ox = 0.5 * l.cw / state.CHAR_W; cam.oy = (0.5 * l.ch - state.NAV_H) / state.CHAR_H;
  cam.oyc = cam.oy - (l.railY - l.Hc * 0.5) * cam.ky / CAM_D;
}
function project(s) {
  var p = s.p, n = s.n, c = cam.c, sn0 = cam.s, z = cam.z;
  for (var i = 0; i < n; i++) {
    var o = i * 4;
    var xr = c * p[o] - sn0 * p[o + 2], zr = sn0 * p[o] + c * p[o + 2];
    var zv = CAM_D - zr, iz = 1 / zv;
    s.vx[i] = xr; s.vy[i] = p[o + 1]; s.vz[i] = zr;
    s.sx[i] = cam.ox + xr * iz * cam.kx * z;
    s.sy[i] = cam.oyc + (cam.oy - p[o + 1] * iz * cam.ky - cam.oyc) * z;
    s.zv[i] = zv;
  }
}
// pointer (grid coords) at view depth zv -> world
var _w = [0, 0, 0];
function unproject(gx, gy, zv) {
  var ux = cam.ox + (gx - cam.ox) / cam.z, uy = cam.oyc + (gy - cam.oyc) / cam.z;
  var xr = (ux - cam.ox) / cam.kx * zv, y = (cam.oy - uy) / cam.ky * zv, zr = CAM_D - zv;
  _w[0] = cam.c * xr + cam.s * zr; _w[1] = y; _w[2] = -cam.s * xr + cam.c * zr;
  return _w;
}

// ---- the fine surface -----------------------------------------------------------------------
// A cubic B-spline through the particles, sampled closer together than the cells are, so that
// every cell the cloth covers gets at least one sample. Separable: across each particle row
// first, then down the columns. The weights depend only on the fine index, so they are tables.
function buildFine(l, s, zoom) {
  var ppu = 0.5 * l.ch * zoom * 1.3;                    // px per world unit, with room for the near folds
  var fx = Math.ceil(l.Wc * ppu / (0.62 * state.CHAR_W)), fy = Math.ceil(l.Hc * ppu / (0.62 * state.CHAR_H));
  var cap = 84000;
  if (fx * fy > cap) { var kk = Math.sqrt(cap / (fx * fy)); fx = Math.floor(fx * kk); fy = Math.floor(fy * kk); }
  fx = Math.max(fx, s.nx); fy = Math.max(fy, s.ny);
  var n = fx * fy;
  var f = {
    fx: fx, fy: fy, n: n, zoom: zoom,
    xi: new Int32Array(fx * 4), xw: new Float32Array(fx * 4), yi: new Int32Array(fy * 4), yw: new Float32Array(fy * 4),
    tx: new Float32Array(fx * s.ny), ty: new Float32Array(fx * s.ny), tz: new Float32Array(fx * s.ny),
    X: new Float32Array(n), Y: new Float32Array(n), Z: new Float32Array(n),
    ku: Math.max(1, Math.round(fx / s.nx * 1.5)), kv: Math.max(1, Math.round(fy / s.ny * 1.5))
  };
  function fill(idx, wt, m, cnt, stride) {
    for (var a = 0; a < m; a++) {
      var u = a / (m - 1) * (cnt - 1), i0 = Math.min(Math.floor(u), cnt - 2), t = u - i0;
      var t2 = t * t, t3 = t2 * t, o = a * 4;
      idx[o] = Math.max(i0 - 1, 0) * stride; idx[o + 1] = i0 * stride; idx[o + 2] = (i0 + 1) * stride; idx[o + 3] = Math.min(i0 + 2, cnt - 1) * stride;
      wt[o] = (1 - 3 * t + 3 * t2 - t3) / 6; wt[o + 1] = (3 * t3 - 6 * t2 + 4) / 6; wt[o + 2] = (-3 * t3 + 3 * t2 + 3 * t + 1) / 6; wt[o + 3] = t3 / 6;
    }
  }
  fill(f.xi, f.xw, fx, s.nx, 1);
  fill(f.yi, f.yw, fy, s.ny, fx);
  return f;
}

function cells(W, H) {
  if (C && C.w === W && C.h === H) return C;
  var n = W * H;
  C = { w: W, h: H, n: n, chars: new Uint8Array(n), r: new Float32Array(n), g: new Float32Array(n), b: new Float32Array(n),
    z: new Float32Array(n), id: new Int32Array(n) };
  return C;
}

// particles -> fine samples -> cells (nearest sample wins)
function surface(s, f, c) {
  var nx = s.nx, ny = s.ny, fx = f.fx, fy = f.fy, xi = f.xi, xw = f.xw, yi = f.yi, yw = f.yw;
  var vx = s.vx, vy = s.vy, vz = s.vz, tx = f.tx, ty = f.ty, tz = f.tz, X = f.X, Y = f.Y, Z = f.Z;
  var a, o, j, i0, i1, i2, i3, w0, w1, w2, w3;
  for (j = 0; j < ny; j++) {
    var ro = j * nx, to = j * fx;
    for (a = 0; a < fx; a++) {
      o = a * 4;
      i0 = ro + xi[o]; i1 = ro + xi[o + 1]; i2 = ro + xi[o + 2]; i3 = ro + xi[o + 3];
      w0 = xw[o]; w1 = xw[o + 1]; w2 = xw[o + 2]; w3 = xw[o + 3];
      tx[to + a] = w0 * vx[i0] + w1 * vx[i1] + w2 * vx[i2] + w3 * vx[i3];
      ty[to + a] = w0 * vy[i0] + w1 * vy[i1] + w2 * vy[i2] + w3 * vy[i3];
      tz[to + a] = w0 * vz[i0] + w1 * vz[i1] + w2 * vz[i2] + w3 * vz[i3];
    }
  }
  var W = c.w, H = c.h, zb = c.z, id = c.id;
  var kx = cam.kx * cam.z, ky = cam.ky, ox = cam.ox, oy = cam.oy, oyc = cam.oyc, zm = cam.z;
  for (var b = 0; b < fy; b++) {
    o = b * 4;
    var r0 = yi[o], r1 = yi[o + 1], r2 = yi[o + 2], r3 = yi[o + 3], bo = b * fx;
    w0 = yw[o]; w1 = yw[o + 1]; w2 = yw[o + 2]; w3 = yw[o + 3];
    for (a = 0; a < fx; a++) {
      var x = w0 * tx[r0 + a] + w1 * tx[r1 + a] + w2 * tx[r2 + a] + w3 * tx[r3 + a];
      var y = w0 * ty[r0 + a] + w1 * ty[r1 + a] + w2 * ty[r2 + a] + w3 * ty[r3 + a];
      var z = w0 * tz[r0 + a] + w1 * tz[r1 + a] + w2 * tz[r2 + a] + w3 * tz[r3 + a];
      var k = bo + a;
      X[k] = x; Y[k] = y; Z[k] = z;
      var zv = CAM_D - z, iz = 1 / zv;
      var cx = Math.floor(ox + x * iz * kx), cy = Math.floor(oyc + (oy - y * iz * ky - oyc) * zm);
      if (cx < 0 || cy < 0 || cx >= W || cy >= H) continue;
      var q = cy * W + cx;
      if (zv < zb[q]) { zb[q] = zv; id[q] = k; }
    }
  }
  // a missed cell between two covered ones takes its neighbour's sample
  for (var yy = 0; yy < H; yy++) {
    var row = yy * W;
    for (var xx = 1; xx < W - 1; xx++) {
      q = row + xx;
      if (id[q] === -1 && id[q - 1] >= 0 && id[q + 1] >= 0) { id[q] = -2 - id[q - 1]; }
    }
    for (xx = 1; xx < W - 1; xx++) { q = row + xx; if (id[q] < -1) { id[q] = -2 - id[q]; zb[q] = zb[q - 1]; } }
  }
}

// light every covered cell once and pick its letter
function shade(s, f, c, t) {
  var W = c.w, H = c.h, n = c.n, id = c.id, zb = c.z, chars = c.chars, R = c.r, G = c.g, B = c.b;
  var fx = f.fx, fy = f.fy, X = f.X, Y = f.Y, Z = f.Z, ku = f.ku, kv = f.kv;
  var hue0 = (318 + t * 7.0) / 360 * 256, hueB = (78 + 34 * Math.sin(t * 0.11)) / 360 * 256;
  var iu = 1 / (fx - 1), iv = 1 / (fy - 1);
  var rips = s.rips, nrp = rips.length, sdx = s.dx * (s.nx - 1), sdy = s.dy * (s.ny - 1);
  var hem0 = 0.905, hem1 = 0.945, count = 0;
  for (var q = 0; q < n; q++) {
    var k = id[q];
    if (k < 0) continue;
    count++;
    var a = k % fx, b = (k / fx) | 0;
    var al = a > 0 ? k - 1 : k, ar = a < fx - 1 ? k + 1 : k, bu = b > 0 ? k - fx : k, bd = b < fy - 1 ? k + fx : k;
    var ux = X[ar] - X[al], uy = Y[ar] - Y[al], uz = Z[ar] - Z[al];
    var wx = X[bu] - X[bd], wy = Y[bu] - Y[bd], wz = Z[bu] - Z[bd];
    var nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
    var m = 1 / (Math.sqrt(nx * nx + ny * ny + nz * nz) + 1e-12);
    nx *= m; ny *= m; nz *= m;
    // the eye
    var ex = -X[k], ey = -Y[k], ez = CAM_D - Z[k], em = 1 / Math.sqrt(ex * ex + ey * ey + ez * ez);
    var ndv = (nx * ex + ny * ey + nz * ez) * em, back = 0;
    if (ndv < 0) { nx = -nx; ny = -ny; nz = -nz; ndv = -ndv; back = 1; }
    var dif = (nx * LX + ny * LY + nz * LZ + 0.3) / 1.3;
    if (dif < 0) dif = 0;
    var ndh = nx * HX + ny * HY + nz * HZ;
    if (ndh < 0) ndh = 0;
    var hi = (ndh * 256) | 0, spec = SPEC[hi], soft = SOFT[hi];
    // the valleys of the folds sit in their own shade
    var a0 = a - ku < 0 ? k - a : k - ku, a1 = a + ku >= fx ? k - a + fx - 1 : k + ku;
    var b0 = b - kv < 0 ? a : k - kv * fx, b1 = b + kv >= fy ? (fy - 1) * fx + a : k + kv * fx;
    var lap = Z[a0] + Z[a1] - 2 * Z[k] + 0.5 * (Z[b0] + Z[b1] - 2 * Z[k]);
    var ao = 1 - lap * 9;
    ao = ao < 0.3 ? 0.3 : ao > 1.12 ? 1.12 : ao;
    var dep = 1 + Z[k] * 0.25;
    dep = dep < 0.72 ? 0.72 : dep > 1.15 ? 1.15 : dep;
    var u = a * iu, v = b * iv;
    var lum = (0.05 + 0.6 * dif * dif) * ao * dep + 0.2 * soft + 0.5 * spec;
    if (back) lum = lum * 0.62;
    // a tap's ripple lights its crest as it goes
    for (var ri = 0; ri < nrp; ri++) {
      var rp = rips[ri], rx = u * sdx - rp.i * s.dx, ry = v * sdy - rp.j * s.dy;
      var ph = (Math.sqrt(rx * rx + ry * ry) - RIP_V * rp.age) / RIP_W;
      if (ph > -1 && ph < 1) lum += 0.3 * (1 - ph * ph) * Math.exp(-rp.age * 1.8);
    }
    lum = lum < 0 ? 0 : lum > 1 ? 1 : lum;
    // shot silk: the warp shows face on, the weft at a glancing angle; the hue drifts down the cloth
    var hs = hue0 + 20 * sn(v * 4.2 + u * 1.7 - t * 0.5) + 9 * sn(u * 5.3 + t * 0.23);
    var fr = (1 - ndv) * 1.7; fr = fr > 1 ? 1 : fr;
    if (back) fr = 1 - 0.5 * fr;
    var ia = ((hs | 0) & 255) * 3, ib = (((hs + hueB) | 0) & 255) * 3;
    var cr = HA[ia] + (HB[ib] - HA[ia]) * fr, cg = HA[ia + 1] + (HB[ib + 1] - HA[ia + 1]) * fr, cb = HA[ia + 2] + (HB[ib + 2] - HA[ia + 2]) * fr;
    // a gold band woven in above the hem, and the selvedges
    if ((v > hem0 && v < hem1) || u < 0.012 || u > 0.988) { cr = cr * 0.25 + 0.75; cg = cg * 0.25 + 0.58; cb = cb * 0.25 + 0.22; lum = lum * 0.85 + 0.15; }
    var kb = 0.36 + 0.7 * lum, wh = 0.75 * spec + 0.12 * soft;
    R[q] = cr * kb + wh; G[q] = cg * kb + wh; B[q] = cb * kb + wh;
    chars[q] = LUM[(lum * 1024) | 0];
  }
  return count;
}

// where the cloth ends, or one fold passes in front of another, draw the edge as a line
function edges(c) {
  var W = c.w, H = c.h, id = c.id, zb = c.z, chars = c.chars, R = c.r, G = c.g, B = c.b;
  var ZX = 0.085, ZY = 0.14;
  for (var y = 0; y < H; y++) {
    for (var x = 0; x < W; x++) {
      var q = y * W + x;
      if (id[q] < 0) continue;
      var z = zb[q];
      var lf = x === 0 ? 0 : id[q - 1] < 0 ? 2 : zb[q - 1] - z > ZX ? 1 : 0;
      var rt = x === W - 1 ? 0 : id[q + 1] < 0 ? 2 : zb[q + 1] - z > ZX ? 1 : 0;
      var up = y === 0 ? 0 : id[q - W] < 0 ? 2 : zb[q - W] - z > ZY ? 1 : 0;
      var dn = y === H - 1 ? 0 : id[q + W] < 0 ? 2 : zb[q + W] - z > ZY ? 1 : 0;
      if (!(lf || rt || up || dn)) continue;
      var e = C_PIPE;
      if (up) e = C_DASH;
      if (dn) e = C_UNDER;
      if (lf) e = up ? C_SL : dn ? C_BS : (lf === 2 ? C_LP : C_PIPE);
      if (rt) e = up ? C_BS : dn ? C_SL : (rt === 2 ? C_RP : C_PIPE);
      if (lf && rt) e = C_PIPE;
      chars[q] = e;
      var outer = lf === 2 || rt === 2 || up === 2 || dn === 2;
      var k = outer ? 1.08 : 0.8, add = outer ? 0.1 : 0.04;
      R[q] = R[q] * k + add; G[q] = G[q] * k + add; B[q] = B[q] * k + add;
    }
  }
}

// the wall behind: a dim field of dots that the air drifts across, darker where the cloth's
// shadow falls on it
function wall(c, t) {
  var W = c.w, H = c.h, id = c.id, chars = c.chars, R = c.r, G = c.g, B = c.b;
  var sxo = Math.max(3, Math.round(W * 0.045)), syo = Math.max(2, Math.round(sxo * state.CHAR_W / state.CHAR_H * 0.8));
  var kx = 5.2 / W, ky = 4.4 / H, nl = WALL_C.length;
  for (var y = 0; y < H; y++) {
    var row = y * W, ys = (y - syo) * W, fy = y / H;
    var band = 1.25 * sn(fy * 3.3 - t * 0.11), vg = 1 - 1.5 * (fy - 0.42) * (fy - 0.42);
    var by = sn(y * ky * 2.1 - t * 0.16);
    for (var x = 0; x < W; x++) {
      var q = row + x;
      if (id[q] >= 0) continue;
      var v = 0.5 + 0.3 * sn(x * kx + band + t * 0.21) + 0.2 * by * sn(x * kx * 2.3 - t * 0.12 + fy * 4);
      v *= vg;
      var sh = y >= syo && x >= sxo && id[ys + x - sxo] >= 0;
      if (sh) v *= 0.32;
      // a little grain, so the field reads as dots and not as stripes
      var hsh = ((x * 374761393 + y * 668265263) ^ (x * 1274126177)) >>> 0;
      v += ((hsh >>> 8) & 255) / 255 * 0.3 - 0.15;
      var gi = (v * nl) | 0;
      var ch = WALL_C[gi < 0 ? 0 : gi >= nl ? nl - 1 : gi];
      chars[q] = ch;
      if (!ch) continue;
      var kk = v < 0.2 ? 0.2 : v > 1 ? 1 : v;
      R[q] = 0.13 + 0.17 * kk; G[q] = 0.105 + 0.12 * kk; B[q] = 0.2 + 0.27 * kk;
    }
  }
}

// threads of air: short dashes carried along by the wind, in front of the wall, behind the cloth
function air(c, s, dt) {
  var W = c.w, H = c.h, id = c.id, chars = c.chars, R = c.r, G = c.g, B = c.b;
  if (!streaks || streaks.w !== W || streaks.h !== H) {
    var n = Math.round(W * H / 420);
    streaks = { w: W, h: H, n: n, x: new Float32Array(n), y: new Float32Array(n), v: new Float32Array(n), ph: new Float32Array(n) };
    for (var i0 = 0; i0 < n; i0++) { streaks.x[i0] = Math.random() * W; streaks.y[i0] = Math.random() * H; streaks.v[i0] = 0.6 + Math.random() * 0.8; streaks.ph[i0] = Math.random() * 6.28; }
  }
  var st = streaks, wv = (0.9 + 0.5 * s.windX + 0.25 * s.wind) * W * 0.11;
  for (var i = 0; i < st.n; i++) {
    st.x[i] += wv * st.v[i] * dt;
    st.y[i] += Math.sin(s.t * 0.9 + st.ph[i]) * dt * 1.6;
    if (st.x[i] > W + 6) { st.x[i] = -6; st.y[i] = Math.random() * H; } else if (st.x[i] < -6) { st.x[i] = W + 6; st.y[i] = Math.random() * H; }
    if (st.y[i] < 3) st.y[i] += H - 3; else if (st.y[i] >= H) st.y[i] -= H - 3;
    var cy = st.y[i] | 0, len = 2 + ((Math.abs(wv) * st.v[i] * 0.22) | 0), dir = wv >= 0 ? -1 : 1;
    if (len > 7) len = 7;
    for (var k = 0; k < len; k++) {
      var cx = (st.x[i] | 0) + dir * k;
      if (cx < 0 || cx >= W || cy < 0 || cy >= H) continue;
      var q = cy * W + cx;
      if (id[q] >= 0) continue;
      var a = (1 - k / len) * (0.5 + 0.5 * st.v[i] / 1.4);
      chars[q] = k === 0 ? 126 : C_DASH;
      R[q] = 0.2 + 0.5 * a; G[q] = 0.18 + 0.42 * a; B[q] = 0.3 + 0.55 * a;
    }
  }
}

function put(c, x, y, code, r, g, b) {
  if (x < 0 || y < 0 || x >= c.w || y >= c.h) return;
  var q = y * c.w + x;
  c.chars[q] = code; c.r[q] = r; c.g[q] = g; c.b[q] = b;
}

// the rail, its rings, and the thread paying a torn corner back in
function rail(c, s, l) {
  var pins = s.pins, first = pins[0], last = pins[pins.length - 1];
  function gxOf(x) { return cam.ox + (cam.c * x) / (CAM_D - cam.s * x) * cam.kx * cam.z; }
  function gyOf(x) { return cam.oyc + (cam.oy - l.railY / (CAM_D - cam.s * x) * cam.ky - cam.oyc) * cam.z; }
  var x0 = Math.round(gxOf(first.x)) - 2, x1 = Math.round(gxOf(last.x)) + 2;
  var y0 = gyOf(first.x) - 1, y1 = gyOf(last.x) - 1;
  for (var x = Math.max(0, x0); x <= Math.min(c.w - 1, x1); x++) {
    var y = Math.round(y0 + (y1 - y0) * (x - x0) / Math.max(1, x1 - x0));
    if (y < 0) continue;
    if (x === x0 || x === x1) put(c, x, y, 79, 0.92, 0.82, 0.62); else put(c, x, y, 61, 0.74, 0.66, 0.5);
  }
  for (var k = 0; k < pins.length; k++) {
    var pn = pins[k], px = Math.round(gxOf(pn.x)), py = Math.round(gyOf(pn.x) - 1);
    if (py < 0) continue;
    var loose = pn.free > 0 || pn.reel;
    put(c, px, py, loose ? 111 : 64, 1, loose ? 0.55 : 0.88, loose ? 0.42 : 0.6);
    if (pn.reel) {
      var tx = s.sx[pn.i], ty = s.sy[pn.i], n = Math.max(1, Math.round(Math.abs(ty - py)));
      for (var q = 1; q < n; q++) put(c, Math.round(px + (tx - px) * q / n), Math.round(py + (ty - py) * q / n), 58, 1, 0.82, 0.62);
    }
  }
}

// ---- input ----------------------------------------------------------------------------------
function nearest(s, gx, gy, maxPx) {
  var best = -1, bd = maxPx * maxPx, cw = state.CHAR_W, chh = state.CHAR_H;
  for (var i = 0; i < s.n; i++) {
    var dx = (s.sx[i] - gx) * cw, dy = (s.sy[i] - gy) * chh, d = dx * dx + dy * dy;
    if (d < bd || (d < bd * 1.5 && best >= 0 && s.zv[i] < s.zv[best] - 0.05 && d < maxPx * maxPx)) { bd = Math.min(d, bd); best = i; }
  }
  return best;
}
function push(s, gx, gy, radPx, dz, dxw) {
  var cw = state.CHAR_W, chh = state.CHAR_H, r2 = radPx * radPx, p = s.p;
  for (var i = 0; i < s.n; i++) {
    if (s.inv[i] === 0) continue;
    var dx = (s.sx[i] - gx) * cw, dy = (s.sy[i] - gy) * chh, d = dx * dx + dy * dy;
    if (d > r2 * 4) continue;
    var f = Math.exp(-d / r2 * 1.6);
    p[i * 4 + 2] += dz * f; p[i * 4] += dxw * f;
  }
}

function input(s, l, dt) {
  var active = state.currentMode === MODE;
  var pinching = pinch0 > 0 || state.time < pinchUntil;
  var gx = pointer.gx, gy = pointer.gy;
  var mvx = ptr.has ? (gx - ptr.px) * state.CHAR_W : 0, mvy = ptr.has ? (gy - ptr.py) * state.CHAR_H : 0;
  ptr.px = gx; ptr.py = gy; ptr.has = true;
  var down = active && pointer.down && !pinching;
  if (down && !ptr.was) {
    var hit = nearest(s, gx, gy, state.isMobile ? 64 : 48);
    if (hit >= 0) {
      s.grab = hit; s.grabZ = s.zv[hit] - 0.12;      // lifted a little toward the eye
      for (var k = 0; k < s.pins.length; k++) if (s.pins[k].i === hit) { s.pins[k].free = 0.7; s.pins[k].reel = false; }
      s.inv[hit] = 0;                                 // the hand outweighs the cloth
    }
    mvx = mvy = 0;
  }
  if (!down && s.grab >= 0) { s.inv[s.grab] = 1; s.grab = -1; }
  if (s.grab >= 0) {
    var w = unproject(gx, gy, s.grabZ);
    s.tx = w[0]; s.ty = w[1]; s.tz = w[2];
  } else if (!pinching) {
    // a hand through the air: the cloth gives where the pointer passes
    var sp = Math.sqrt(mvx * mvx + mvy * mvy);
    if (sp > 0.5 && sp < 400) {
      var k2 = Math.min(1, sp / 36) * (down ? 2.2 : 1);
      push(s, gx, gy, down ? 110 : 80, -0.0045 * k2, mvx / l.ch * 0.012 * (down ? 2 : 1));
      if (down) { s.gustX = clamp(s.gustX + mvx * 0.02, -5, 5); }
    }
  }
  if (active && pointer.clicked) {
    pointer.clicked = false;
    if (!pinching) {
      // the tap lands on the nearest bit of cloth and a ripple runs out from there
      var at = nearest(s, gx, gy, 1e4);
      if (at >= 0 && s.rips.length < 4) s.rips.push({ i: at % s.nx, j: (at / s.nx) | 0, age: 0, amp: 55 });
      push(s, gx, gy, 90, -0.012, 0);
      s.gustZ = clamp(s.gustZ - 0.3, -6, 6);
    }
  }
  ptr.was = down;
}

function onWheel(e) {
  if (state.currentMode !== MODE) return;
  e.preventDefault();
  userZoom = clamp(userZoom * Math.exp(-e.deltaY * 0.0012), 0.6, 1.7);
  zoomIdle = 0;
}
function onTouchStart(e) {
  if (state.currentMode !== MODE || e.touches.length < 2) return;
  pinch0 = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
  pinchZ0 = userZoom; pinchUntil = state.time + 0.5;
}
function onTouchMove(e) {
  if (state.currentMode !== MODE || e.touches.length < 2 || pinch0 <= 0) return;
  var d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
  userZoom = clamp(pinchZ0 * d / pinch0, 0.6, 1.7);
  zoomIdle = 0; pinchUntil = state.time + 0.5;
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

// ---- lifecycle ------------------------------------------------------------------------------
function build() {
  L = layout();
  if (!L) return;
  S = newSim(L);
  F = null;
  // let it hang and find its folds before anyone sees it
  normals(S);
  for (var i = 0; i < 300; i++) { S.t += SUB_DT; if (i % 4 === 0) normals(S); substep(S, false); }
  S.lastT = state.time;
  streaks = null; ptr.has = false; ptr.was = false;
}

function initSilk() {
  state.GLYPH_WEIGHT = WEIGHT;
  if (state.FONT_SCALE !== FONT_K) { state.FONT_SCALE = FONT_K; resize(); }
  listen(true);
  build();
  if (typeof window !== 'undefined') {
    // test hook (screenshot harness): what the cloth is doing and what a frame costs
    window.__silk = function () {
      if (!S) return null;
      var loose = 0; for (var k = 0; k < S.pins.length; k++) if (S.pins[k].free > 0 || S.pins[k].reel) loose++;
      var x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
      for (k = 0; k < S.n; k++) { x0 = Math.min(x0, S.sx[k]); x1 = Math.max(x1, S.sx[k]); z0 = Math.min(z0, S.p[k * 4 + 2]); z1 = Math.max(z1, S.p[k * 4 + 2]); }
      return { box: [+x0.toFixed(1), +x1.toFixed(1), +z0.toFixed(2), +z1.toFixed(2)], t: +S.t.toFixed(2), ms: +perf.ms.toFixed(2), sim: +perf.sim.toFixed(2), surf: +perf.surf.toFixed(2), shade: +perf.shade.toFixed(2),
        chars: perf.chars, cloth: perf.cloth, cells: state.COLS * state.ROWS, cols: state.COLS, rows: state.ROWS,
        nx: S.nx, ny: S.ny, fine: F ? [F.fx, F.fy] : null, zoom: +userZoom.toFixed(2), grab: S.grab, loose: loose,
        pins: S.pins.length, rips: S.rips.length, canvases: document.querySelectorAll('canvas').length };
    };
  }
}

function cleanupSilk() {
  state.GLYPH_WEIGHT = 0;
  if (state.FONT_SCALE !== 1) { state.FONT_SCALE = 1; resize(); }
  listen(false);
  S = null; L = null; F = null; C = null; streaks = null; userZoom = 1; pinch0 = 0;
  if (typeof window !== 'undefined') { try { delete window.__silk; } catch (e) { window.__silk = undefined; } }
}

function renderSilk() {
  clearCanvas();
  var W = state.COLS, H = state.ROWS;
  if (state.currentMode !== MODE) return;
  var j0 = performance.now();
  // the grid, nav or window changed: rehang the cloth for the new frame
  var r = state.canvas.getBoundingClientRect();
  if (!S || !L || L.cols !== W || L.rows !== H || L.navH !== state.NAV_H || L.charW !== state.CHAR_W || Math.abs(L.cw - r.width) > 0.5 || Math.abs(L.ch - r.height) > 0.5) build();
  if (!S) return;
  var t = state.time, dt = clamp(t - S.lastT, 0, 0.1); S.lastT = t;
  zoomIdle += dt;
  if (zoomIdle > 10 && pinch0 <= 0) userZoom += (1 - userZoom) * Math.min(dt * 0.25, 1);
  setCamera(L, t);
  project(S);
  input(S, L, dt);
  stepSim(S, dt);
  project(S);
  var j1 = performance.now();

  // the fine grid follows the zoom in 12% steps, so the cells stay covered without oversampling
  var zq = Math.pow(1.12, Math.ceil(Math.log(userZoom) / Math.log(1.12) - 1e-6));
  if (!F || F.zoom !== zq) F = buildFine(L, S, zq);
  var c = cells(W, H);
  c.chars.fill(0); c.id.fill(-1); c.z.fill(1e9);
  surface(S, F, c);
  var j2 = performance.now();
  perf.cloth = shade(S, F, c, t);
  edges(c);
  wall(c, t);
  air(c, S, dt);
  rail(c, S, L);

  // paint: every cell that holds a letter, and nothing else
  var n = c.n, cc = c.chars, R = c.r, G = c.g, B = c.b, chars = 0;
  for (var i = 0; i < n; i++) {
    var code = cc[i];
    if (!code) continue;
    chars++;
    var rr = R[i], gg = G[i], bb = B[i], mx = rr > gg ? (rr > bb ? rr : bb) : (gg > bb ? gg : bb);
    var gain = mx * GAIN > 1 ? 1 / mx : GAIN;
    drawChar(CH[code], i % W, (i / W) | 0, (rr * gain * 255) | 0, (gg * gain * 255) | 0, (bb * gain * 255) | 0, 1);
  }
  perf.chars = chars;
  var j3 = performance.now();
  perf.sim += ((j1 - j0) - perf.sim) * 0.05; perf.surf += ((j2 - j1) - perf.surf) * 0.05; perf.shade += ((j3 - j2) - perf.shade) * 0.05;
  perf.ms += ((j3 - j0) - perf.ms) * 0.05;
}

registerMode(MODE, { init: initSilk, render: renderSilk, cleanup: cleanupSilk });
