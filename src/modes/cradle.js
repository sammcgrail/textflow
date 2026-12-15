import { clearCanvas, drawChar } from '../core/draw.js';
import { pointer } from '../core/pointer.js';
import { registerMode } from '../core/registry.js';
import { state } from '../core/state.js';
import { resize } from '../core/canvas.js';

// cradle: a Newton's cradle on a tiled floor, drawn at the micro font (a 6 x 12 device-pixel
// cell on a phone, about 195 x 161 glyphs). Every cell is one ray cast on the CPU into a scene
// made of maths: five polished balls (ray-sphere), a frame of two arches (ray-capsule), the
// strings (projected lines), a checker floor with the balls' and frame's shadows, and a dark
// studio with soft boxes overhead. The balls are mirrors: each ball cell traces one
// reflection ray, so the floor, the lights and the neighbouring balls (which reflect once
// more) show in them. The lit brightness of a cell picks its glyph, the colour is its own.
// No shader, no image, nothing under the text.
//
// Physics: five pendulums (one angle each) at 240 Hz with pairwise elastic impulses, so the
// momentum walks down the row the way the real thing does, and dies off slowly.
//
// Tap / click a ball: it is pulled up, together with the balls outside it, and let go
//   (tap the second ball: two swing in, two swing out). Tap anything else: next finish
//   (chrome, gold, pool balls, copper).
// Drag: orbit the camera; a flick keeps it spinning. Pinch / wheel: zoom at that point.
// Left alone it turns slowly and pulls a ball itself when the swing dies.

var MODE = 'cradle';
var GLYPH_PX = 9;                   // font size in device pixels (microdive's)
var FONT_MIN = 3, FONT_MAX = 6.5;   // CSS px
var WEIGHT = 0.13;
// light -> heavy; past the punctuation all full-height glyphs, so rows do not read as stripes
var RAMP = ',:;!i|l1tfj][}{I7JLTYVXZCUO0Q8#%&B@$';
var NR = RAMP.length;
var METAL = ':;!|lIIHH#M';          // the frame: brushed, mostly upright strokes
var NM = METAL.length;
var GL = ' ' + RAMP + METAL + "()/\\-_|=*+.'`~";
var CH = [];
for (var ci = 0; ci < GL.length; ci++) CH[ci] = GL[ci];
function gi(c) { return GL.indexOf(c, 1 + NR + NM) >= 0 ? GL.indexOf(c, 1 + NR + NM) : GL.indexOf(c); }
var G_LP = gi('('), G_RP = gi(')'), G_SL = gi('/'), G_BS = gi('\\'), G_DASH = gi('-'), G_US = gi('_'), G_PIPE = gi('|');
var G_STAR = gi('*'), G_PLUS = gi('+'), G_DOT = gi('.'), G_TICK = gi("'"), G_COMMA = 1, G_COLON = 2;
var M0 = 1 + NR, FLOOR_TOP = 23;      // the floor stops short of the heaviest glyphs: those are for the balls

function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }

// ---- the object ----------------------------------------------------------------------
var N = 5, R = 0.62, R2 = R * R, SP = 2 * R + 0.004;
var LEN = 4.9, RAIL_Y = 6.3, RAIL_Z = 1.45, LEG_X = N * R + 0.5, FR = 0.1;
var GRAV = LEN * Math.pow(2 * Math.PI / 1.5, 2);     // a 1.5 s swing
var REST = 0.996, LIFT = 0.5, LIFT_T = 0.42, HOLD_T = 0.1;
var TILE = 1.7, TI = 1 / TILE;
var LX = 0.45, LY = 0.82, LZ = 0.35;
(function () { var l = Math.hypot(LX, LY, LZ); LX /= l; LY /= l; LZ /= l; })();
var PIV = new Float64Array(N);
for (var pi = 0; pi < N; pi++) PIV[pi] = (pi - (N - 1) / 2) * SP;

// the frame: two arches, each leg - rail - leg, as capsules [ax, ay, az, bx, by, bz]
var CAPS = [];
[-RAIL_Z, RAIL_Z].forEach(function (z) {
  CAPS.push([-LEG_X, 0, z, -LEG_X, RAIL_Y, z], [-LEG_X, RAIL_Y, z, LEG_X, RAIL_Y, z], [LEG_X, RAIL_Y, z, LEG_X, 0, z]);
});
// their shadows on the floor: 2D segments [ax, az, bx, bz]
var SEG = new Float64Array(CAPS.length * 4), SEG_I = new Float64Array(CAPS.length), SEG_BB = [1e9, 1e9, -1e9, -1e9];
CAPS.forEach(function (c, k) {
  var ax = c[0] - LX * c[1] / LY, az = c[2] - LZ * c[1] / LY, bx = c[3] - LX * c[4] / LY, bz = c[5] - LZ * c[4] / LY;
  SEG[k * 4] = ax; SEG[k * 4 + 1] = az; SEG[k * 4 + 2] = bx; SEG[k * 4 + 3] = bz;
  SEG_I[k] = 1 / ((bx - ax) * (bx - ax) + (bz - az) * (bz - az));
  SEG_BB[0] = Math.min(SEG_BB[0], ax - 0.3, bx - 0.3); SEG_BB[1] = Math.min(SEG_BB[1], az - 0.3, bz - 0.3);
  SEG_BB[2] = Math.max(SEG_BB[2], ax + 0.3, bx + 0.3); SEG_BB[3] = Math.max(SEG_BB[3], az + 0.3, bz + 0.3);
});

// ---- finishes --------------------------------------------------------------------------
// [ball tints (N x rgb), mirror, diffuse, floor A rgb, floor B rgb, frame rgb, backdrop rgb]
var NP = N * 3 + 2 + 12;
function finish(balls, km, kd, fa, fb, fr, bg) {
  var p = new Float32Array(NP), i;
  for (i = 0; i < N; i++) { var b = balls[i % balls.length]; p[i * 3] = b[0]; p[i * 3 + 1] = b[1]; p[i * 3 + 2] = b[2]; }
  p[N * 3] = km; p[N * 3 + 1] = kd;
  [fa, fb, fr, bg].forEach(function (c, k) { for (var q = 0; q < 3; q++) p[N * 3 + 2 + k * 3 + q] = c[q]; });
  return p;
}
var FIN = [
  finish([[0.93, 0.96, 1.0]], 1, 0, [0.84, 0.88, 0.97], [0.07, 0.14, 0.34], [0.72, 0.78, 0.9], [0.2, 0.3, 0.55]),
  finish([[1.0, 0.76, 0.3]], 1, 0, [0.94, 0.85, 0.68], [0.36, 0.05, 0.09], [0.95, 0.74, 0.36], [0.5, 0.22, 0.14]),
  finish([[1.0, 0.8, 0.08], [0.1, 0.32, 1.0], [1.0, 0.12, 0.1], [0.6, 0.18, 0.9], [1.0, 0.45, 0.04]], 0.3, 0.9,
    [0.12, 0.62, 0.34], [0.05, 0.4, 0.22], [0.62, 0.38, 0.18], [0.1, 0.34, 0.22]),
  finish([[1.0, 0.56, 0.42]], 1, 0, [0.86, 0.95, 0.92], [0.03, 0.3, 0.33], [0.42, 0.44, 0.5], [0.1, 0.36, 0.42])
];
var P = new Float32Array(FIN[0]);      // the finish in use (cross-faded)
var O_KM = N * 3, O_KD = N * 3 + 1, O_FA = N * 3 + 2, O_FB = N * 3 + 5, O_FR = N * 3 + 8, O_BG = N * 3 + 11;

var G = null, S = null;
var listening = false, pinchD = 0, pinchX = 0, pinchY = 0, pinchUntil = 0;
var dragging = false, lastPX = 0, lastPY = 0;
var stat = { frame: 0, worst: 0, n: 0, t0: 0, last: 0, slow: 0, gap: 0, chars: 0 };

// ---- camera ----------------------------------------------------------------------------
var CX = 0, CY = 3, CZ = 20, FX = 0, FY = 0, FZ = -1, RX = 1, RZ = 0, UX = 0, UY = 1, UZ = 0;
var FL = 600, OX = 0, OY = 0;
var TY = 3.05, DIST = 22;
var _sx = 0, _sy = 0, _vz = 0, _dist = 0;
function project(x, y, z) {
  var dx = x - CX, dy = y - CY, dz = z - CZ;
  _vz = dx * FX + dy * FY + dz * FZ;
  var s = FL / (_vz < 0.2 ? 0.2 : _vz);
  _sx = OX + (dx * RX + dz * RZ) * s;
  _sy = OY - (dx * UX + dy * UY + dz * UZ) * s;
  _dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
}
function setCamera() {
  var cp = Math.cos(S.pitch);
  CX = DIST * Math.sin(S.yaw) * cp; CY = TY + DIST * Math.sin(S.pitch); CZ = DIST * Math.cos(S.yaw) * cp;
  FX = -CX; FY = TY - CY; FZ = -CZ;
  var l = Math.hypot(FX, FY, FZ); FX /= l; FY /= l; FZ /= l;
  RX = -FZ; RZ = FX; l = Math.hypot(RX, RZ) || 1; RX /= l; RZ /= l;
  UX = -RZ * FY; UY = RZ * FX - RX * FZ; UZ = RX * FY;
  var wpx = G.w * G.cw, hpx = G.h * G.ch;
  // the fit follows the turn: end-on the cradle is narrow, so on a tall screen the camera moves in
  var hw = Math.hypot(5.3 * Math.cos(S.yaw), 2.1 * Math.sin(S.yaw)) + 0.25;
  FL = DIST * Math.min(wpx / (2 * hw), hpx / 8.4) * S.zoom;
  OX = wpx / 2 + S.offX; OY = hpx / 2 + S.offY;
}

// ---- physics ---------------------------------------------------------------------------
var SUB = 1 / 240;
function newSim() {
  var s = {
    th: new Float64Array(N), om: new Float64Array(N), kin: new Uint8Array(N), bx: new Float64Array(N), by: new Float64Array(N),
    flash: new Float32Array(N), lift: null, time: 0, quiet: 0, lastLift: 0, userAt: -100, acc: 0, lastT: state.time,
    yaw: state.isMobile ? 1.0 : 0.62, pitch: state.isMobile ? 0.5 : 0.3, yawV: 0, pitchV: 0, idleDir: 1, idleAt: 0, zoom: 1, offX: 0, offY: 0,
    fin: 0, finFrom: new Float32Array(FIN[0]), finT: 1,
    sp: new Float32Array(64 * 7), spN: 0, hits: 0
  };
  return s;
}
function place() {
  for (var i = 0; i < N; i++) { S.bx[i] = PIV[i] + LEN * Math.sin(S.th[i]); S.by[i] = RAIL_Y - LEN * Math.cos(S.th[i]); }
}
// pull balls a..b up to the side dir and let them go
function lift(a, b, dir) {
  if (S.lift) return false;
  var from = [];
  for (var i = a; i <= b; i++) { from.push(S.th[i]); S.kin[i] = 1; S.om[i] = 0; }
  S.lift = { a: a, b: b, to: dir * LIFT, t: 0, from: from };
  S.lastLift = S.time;
  return true;
}
function autoLift() {
  var u = Math.random(), k = u < 0.45 ? 1 : u < 0.8 ? 2 : 3;
  if (Math.random() < 0.5) lift(0, k - 1, -1); else lift(N - k, N - 1, 1);
}
function spark(x, y, v) {
  var n = Math.min(9, 3 + (v * 0.9 | 0)), sp = S.sp;
  for (var q = 0; q < n; q++) {
    var o = (S.spN++ % 64) * 7, a = Math.random() * 6.2832, e = Math.random() * 2 - 1, sv = (1.5 + Math.random() * 3.5) * Math.min(1.5, 0.5 + v * 0.12), c = Math.sqrt(1 - e * e);
    sp[o] = x; sp[o + 1] = y; sp[o + 2] = 0;
    sp[o + 3] = Math.cos(a) * c * sv * 0.5; sp[o + 4] = e * sv + 1.2; sp[o + 5] = Math.sin(a) * c * sv;
    sp[o + 6] = 0.22 + Math.random() * 0.3;
  }
}
function simStep(dt) {
  var th = S.th, om = S.om, kin = S.kin, i, L = S.lift;
  S.time += dt;
  if (L) {
    L.t += dt;
    var u = clamp(L.t / LIFT_T, 0, 1), e = u * u * (3 - 2 * u);
    for (i = L.a; i <= L.b; i++) { th[i] = L.from[i - L.a] + (L.to - L.from[i - L.a]) * e; om[i] = 0; }
    if (L.t >= LIFT_T + HOLD_T) { for (i = L.a; i <= L.b; i++) kin[i] = 0; S.lift = null; }
  }
  var damp = 1 - (L ? 6 : 0.035) * dt, gl = GRAV / LEN, amp = 0;
  for (i = 0; i < N; i++) {
    if (kin[i]) continue;
    om[i] = (om[i] - gl * Math.sin(th[i]) * dt) * damp;
    th[i] += om[i] * dt;
    var a = Math.abs(th[i]) + Math.abs(om[i]) / Math.sqrt(gl);
    if (a > amp) amp = a;
  }
  for (var pass = 0; pass < 6; pass++) {
    for (i = 0; i < N - 1; i++) {
      var j = i + 1, si = Math.sin(th[i]), ci2 = Math.cos(th[i]), sj = Math.sin(th[j]), cj = Math.cos(th[j]);
      var dx = PIV[j] + LEN * sj - PIV[i] - LEN * si, dy = LEN * (ci2 - cj), d2 = dx * dx + dy * dy;
      if (d2 >= 4 * R2) continue;
      var d = Math.sqrt(d2), nx = dx / d, ny = dy / d;
      var nti = nx * ci2 + ny * si, ntj = nx * cj + ny * sj;
      var ki = kin[i] ? 0 : nti * nti, kj = kin[j] ? 0 : ntj * ntj, ks = ki + kj;
      if (ks < 1e-6) continue;
      var vrel = LEN * (om[j] * ntj - om[i] * nti);
      if (vrel < 0) {
        var jm = -(1 + REST) * vrel / ks;
        if (!kin[i]) om[i] -= jm * nti / LEN;
        if (!kin[j]) om[j] += jm * ntj / LEN;
        if (pass === 0 && vrel < -1.4) {
          S.hits++;
          S.flash[i] = S.flash[j] = Math.min(1, -vrel * 0.12);
          spark((PIV[i] + LEN * si + PIV[j] + LEN * sj) / 2, RAIL_Y - LEN * (ci2 + cj) / 2, -vrel);
        }
      }
      var pen = 2 * R - d;
      if (ki > 0.04) th[i] -= pen * (ki / ks) / (LEN * nti);
      if (kj > 0.04) th[j] += pen * (kj / ks) / (LEN * ntj);
    }
  }
  // left alone: pull a ball when the swing has died, or has gone on long enough
  if (!L) {
    S.quiet = amp < 0.07 ? S.quiet + dt : 0;
    var idle = S.time - S.userAt > 14;
    if (S.quiet > (idle ? 1.2 : 5) || (idle && S.time - S.lastLift > 24)) autoLift();
  }
  // sparks
  var sp = S.sp;
  for (i = 0; i < 64; i++) {
    var o = i * 7;
    if (sp[o + 6] <= 0) continue;
    sp[o + 6] -= dt; sp[o + 4] -= 14 * dt;
    sp[o] += sp[o + 3] * dt; sp[o + 1] += sp[o + 4] * dt; sp[o + 2] += sp[o + 5] * dt;
  }
}

// ---- shading ---------------------------------------------------------------------------
var _r = 0, _g = 0, _b = 0, _far = 0, FLAT = false;
var SHX = new Float64Array(N), SHZ = new Float64Array(N);     // where each ball's shadow falls
var SH_R2 = R2 / (LY * LY) * 1.25;

// the floor at (x, z); foot = how many tiles one cell covers there (the checker fades out as it grows)
var F0 = 0, F1 = 0, F2 = 0, F3 = 0, F4 = 0, F5 = 0;           // floor B rgb, then A - B (set per frame)
var BB0 = 0, BB1 = 0, BB2 = 0, BB3 = 0;                         // the box round the balls' shadows
function floorColor(x, z, foot) {
  var u = x * TI + 4096, v = z * TI + 4096, iu = u | 0, iv = v | 0, fu = u - iu, fv = v - iv;
  var k = foot > 0.7 ? 0 : 1 - foot * 1.4285;
  var a = 0.5 + ((((iu + iv) & 1) ? 0.5 : -0.5)) * k;
  if (foot < 0.25) {                                            // the joints between tiles
    var e = fu < fv ? fu : fv; if (1 - fu < e) e = 1 - fu; if (1 - fv < e) e = 1 - fv;
    if (e < 0.035) a *= 0.6;
  }
  var sh = 1, q, s;
  if (x > BB0 && x < BB2 && z > BB1 && z < BB3) {
    for (q = 0; q < N; q++) {
      var qx = x - SHX[q], qz = z - SHZ[q], q2 = qx * qx + qz * qz;
      if (q2 > SH_R2) continue;
      var ql = qx * LX + qz * LZ, d2 = q2 - ql * ql;
      if (d2 < R2 * 1.15) { s = d2 < R2 * 0.7 ? 0 : (d2 - R2 * 0.7) / (R2 * 0.45); if (s < sh) sh = s; }
    }
  }
  if (sh > 0.45 && x > SEG_BB[0] && x < SEG_BB[2] && z > SEG_BB[1] && z < SEG_BB[3]) {
    for (q = 0; q < 24; q += 4) {
      var ax = SEG[q], az = SEG[q + 1], ex = SEG[q + 2] - ax, ez = SEG[q + 3] - az, px = x - ax, pz = z - az;
      var h = (px * ex + pz * ez) * SEG_I[q >> 2]; h = h < 0 ? 0 : h > 1 ? 1 : h;
      px -= ex * h; pz -= ez * h;
      var dd = px * px + pz * pz;
      if (dd < 0.03) { s = 0.45 + dd * 18; if (s < sh) sh = s; }
    }
  }
  if (FLAT) { a = 0.5; sh = 1; }                                // (tests: no tiles, no shadows)
  var far = (x * x + z * z) * 0.03, m = (0.12 + 0.68 * sh) / (1 + far);
  _far = far / (1 + far);                                       // 0 under the cradle, 1 at the horizon
  _r = (F0 + F3 * a) * m; _g = (F1 + F4 * a) * m; _b = (F2 + F5 * a) * m;
}

// the studio: a glow at the horizon, three soft boxes overhead, the key light
function env(rx, ry, rz) {
  var h = ry < 0 ? 0 : ry, hz = 1 / (1 + h * h * 22), dome = 0.045 + 0.13 * h * h;
  var r = P[O_BG] * hz * 0.95 + dome, g = P[O_BG + 1] * hz * 0.95 + dome * 1.05, b = P[O_BG + 2] * hz * 0.95 + dome * 1.3, a, c, w;
  if (h > 0.08) {
    var inv = 1 / h, u = rx * inv, v = rz * inv;
    a = 1.25 - Math.abs(u - 0.5); c = 0.55 - Math.abs(v - 0.35);
    if (a > 0 && c > 0) { w = (a > 0.16 ? 1 : a * 6.25) * (c > 0.16 ? 1 : c * 6.25) * 1.5; r += w; g += w; b += w; }
    a = 0.24 - Math.abs(u + 1.7); c = 1.8 - Math.abs(v + 0.2);
    if (a > 0 && c > 0) { w = (a > 0.1 ? 1 : a * 10) * (c > 0.16 ? 1 : c * 6.25); r += w * 1.3; g += w * 0.95; b += w * 0.6; }
    a = 0.55 - Math.abs(u + 0.2); c = 0.36 - Math.abs(v + 1.6);
    if (a > 0 && c > 0) { w = (a > 0.12 ? 1 : a * 8.3) * (c > 0.12 ? 1 : c * 8.3); r += w * 0.55; g += w * 0.8; b += w * 1.25; }
  }
  // two tall windows on the walls, one warm, one cool
  if (h > 0.04 && h < 0.62) {
    var il = 1 / Math.sqrt(rx * rx + rz * rz + 1e-6), e = (h < 0.1 ? (h - 0.04) * 16.6 : 1) * (h > 0.54 ? (0.62 - h) * 12.5 : 1);
    a = (-0.62 * rx - 0.78 * rz) * il - 0.9;
    if (a > 0) { w = (a > 0.025 ? 1 : a * 40) * e; r += w * 1.15; g += w * 0.9; b += w * 0.62; }
    a = (0.9 * rx - 0.44 * rz) * il - 0.94;
    if (a > 0) { w = (a > 0.02 ? 1 : a * 50) * e * 0.8; r += w * 0.6; g += w * 0.85; b += w * 1.2; }
  }
  var s = rx * LX + ry * LY + rz * LZ;
  if (s > 0.99) { w = (s - 0.99) * 100; w *= w * 3; r += w; g += w * 0.95; b += w * 0.85; }
  _r = r; _g = g; _b = b;
}

// what a mirror at p sees along r (not ball `self`): another ball (which reflects once more), the floor, the studio
function trace(px, py, pz, rx, ry, rz, self) {
  var best = 1e9, hit = -1, k, bx = S.bx, by = S.by;
  for (k = 0; k < N; k++) {
    if (k === self) continue;
    var ox = px - bx[k], oy = py - by[k], b = ox * rx + oy * ry + pz * rz;
    if (b >= 0) continue;
    var disc = b * b - (ox * ox + oy * oy + pz * pz - R2);
    if (disc <= 0) continue;
    var t = -b - Math.sqrt(disc);
    if (t > 0 && t < best) { best = t; hit = k; }
  }
  if (hit >= 0) {
    var hx = px + rx * best, hy = py + ry * best, hz = pz + rz * best;
    var nx = (hx - bx[hit]) / R, ny = (hy - by[hit]) / R, nz = hz / R;
    var ndv = -(nx * rx + ny * ry + nz * rz), qx = rx + 2 * ndv * nx, qy = ry + 2 * ndv * ny, qz = rz + 2 * ndv * nz;
    if (qy < -0.02) { var t2 = -hy / qy; floorColor(hx + qx * t2, hz + qz * t2, 0.3); } else env(qx, qy, qz);
    var km = P[O_KM] * 0.9, kd = P[O_KD] * (0.25 + 0.75 * Math.max(0, nx * LX + ny * LY + nz * LZ)), h3 = hit * 3, f = 0.1 * (1 - P[O_KM]);
    _r = _r * (P[h3] * km + f) + P[h3] * kd; _g = _g * (P[h3 + 1] * km + f) + P[h3 + 1] * kd; _b = _b * (P[h3 + 2] * km + f) + P[h3 + 2] * kd;
  } else if (ry < -0.01) {
    var tf = -py / ry;
    floorColor(px + rx * tf, pz + rz * tf, tf * 0.02 / -ry);
  } else env(rx, ry, rz);
}

function frameConsts() {
  var e = Math.sqrt(SH_R2) + 0.05;
  BB0 = BB1 = 1e9; BB2 = BB3 = -1e9;
  for (var i = 0; i < N; i++) {
    var x = SHX[i] = S.bx[i] - LX * S.by[i] / LY, z = SHZ[i] = -LZ * S.by[i] / LY;
    if (x - e < BB0) BB0 = x - e; if (x + e > BB2) BB2 = x + e; if (z - e < BB1) BB1 = z - e; if (z + e > BB3) BB3 = z + e;
  }
  F0 = P[O_FB]; F1 = P[O_FB + 1]; F2 = P[O_FB + 2]; F3 = P[O_FA] - F0; F4 = P[O_FA + 1] - F1; F5 = P[O_FA + 2] - F2;
}

// ---- cell buffers ----------------------------------------------------------------------
var LG = new Float32Array(257), GN = new Float32Array(257);
for (var lq = 0; lq <= 256; lq++) { LG[lq] = Math.pow(lq / 256, 0.62) * (NR - 1); GN[lq] = 255 * (0.2 + 0.8 * Math.pow(lq / 256, 0.45)); }

function buildGrid() {
  var W = state.COLS, H = state.ROWS, n = W * H, hs = new Float32Array(n), hs2 = new Float32Array(n);
  for (var i = 0; i < n; i++) {
    var x = i % W, y = (i / W) | 0;
    var h = Math.imul(x ^ Math.imul(y, 0x27d4eb2d), 0x85ebca6b); h ^= h >>> 15; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 13;
    hs[i] = (h >>> 0) / 4294967296;
    h = Math.imul(h ^ 0x9e3779b9, 0x85ebca6b); h ^= h >>> 15;
    hs2[i] = (h >>> 0) / 4294967296;
  }
  return {
    w: W, h: H, n: n, cw: state.CHAR_W, ch: state.CHAR_H, hs: hs, hs2: hs2,
    code: new Uint8Array(n), r: new Uint8Array(n), g: new Uint8Array(n), b: new Uint8Array(n), z: new Float32Array(n),
    dx: new Float32Array(n), dy: new Float32Array(n), dz: new Float32Array(n)
  };
}

// colour (_r, _g, _b, linear) -> the cell: its brightness picks the glyph from the ramp at
// `base` (`top` = its last index), dithered by the cell's hash; the colour keeps its hue
function put(id, base, top, z) {
  var g = G, l = 0.3 * _r + 0.55 * _g + 0.15 * _b, m = _r > _g ? _r : _g; if (_b > m) m = _b;
  if (l > 1) l = 1;
  if (l < 0.03 && l * 33 < g.hs2[id]) { g.code[id] = 0; g.z[id] = z; return; }
  var q = (l * 256) | 0, k = GN[q] / (m > 1e-4 ? m : 1e-4);
  var c = (LG[q] * top / (NR - 1) + g.hs[id] * 0.9) | 0;
  g.code[id] = base + (c > top ? top : c);
  g.r[id] = _r * k; g.g[id] = _g * k; g.b[id] = _b * k; g.z[id] = z;
}

// rays, the floor and the backdrop: every cell
function passFloor() {
  var g = G, W = g.w, H = g.h, cw = g.cw, ch = g.ch, DXa = g.dx, DYa = g.dy, DZa = g.dz, hs = g.hs, hs2 = g.hs2;
  var footK = ch / (FL * TILE), id = 0;
  for (var j = 0; j < H; j++) {
    var v = OY - (j + 0.5) * ch, bx = FX * FL + UX * v, by = FY * FL + UY * v, bz = FZ * FL + UZ * v;
    for (var i = 0; i < W; i++, id++) {
      var u = (i + 0.5) * cw - OX, dx = bx + RX * u, dy = by, dz = bz + RZ * u, inv = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
      dx *= inv; dy *= inv; dz *= inv;
      DXa[id] = dx; DYa[id] = dy; DZa[id] = dz;
      // the backdrop: sparse punctuation, denser where the studio glows. It is the same field on
      // both sides of the horizon: the far floor is dark, so there the backdrop shows through
      // the cells the floor leaves empty and no row is ever a hard edge
      var hz = 1 / (1 + dy * dy * 22), den = 0.07 + 0.5 * hz * hz;
      if (dy < -0.004) {
        var t = -CY / dy;
        floorColor(CX + dx * t, CZ + dz * t, t * footK / -dy);
        put(id, 1, FLOOR_TOP, t);
        if (g.code[id]) continue;
        den *= _far * _far;
      } else g.z[id] = 1e9;
      if (hs[id] < den) {
        var k = 255 * (0.3 + 0.7 * hz) * (0.6 + 0.4 * hs2[id]), c = hs2[id];
        g.code[id] = c < 0.3 ? G_DOT : c < 0.55 ? G_COMMA : c < 0.75 ? G_COLON : c < 0.9 ? G_TICK : G_PLUS;
        g.r[id] = P[O_BG] * k; g.g[id] = P[O_BG + 1] * k; g.b[id] = P[O_BG + 2] * k;
      } else g.code[id] = 0;
    }
  }
}

function passBalls() {
  var g = G, W = g.w, H = g.h, DXa = g.dx, DYa = g.dy, DZa = g.dz, Z = g.z;
  var km = P[O_KM], kd = P[O_KD];
  for (var k = 0; k < N; k++) {
    var bx = S.bx[k], by = S.by[k];
    project(bx, by, 0);
    if (_vz < R + 0.3) continue;
    var rad = FL * R / (_vz - R) * 1.12 + 2;
    var i0 = Math.max(0, Math.floor((_sx - rad) / g.cw)), i1 = Math.min(W - 1, Math.ceil((_sx + rad) / g.cw));
    var j0 = Math.max(0, Math.floor((_sy - rad) / g.ch)), j1 = Math.min(H - 1, Math.ceil((_sy + rad) / g.ch));
    var ox = CX - bx, oy = CY - by, oz = CZ, cc = ox * ox + oy * oy + oz * oz - R2;
    var tr = P[k * 3], tg = P[k * 3 + 1], tb = P[k * 3 + 2], fl = S.flash[k] * 0.35;
    for (var j = j0; j <= j1; j++) {
      for (var i = i0, id = j * W + i0; i <= i1; i++, id++) {
        var dx = DXa[id], dy = DYa[id], dz = DZa[id], b = ox * dx + oy * dy + oz * dz, disc = b * b - cc;
        if (disc <= 0) continue;
        var t = -b - Math.sqrt(disc);
        if (t <= 0 || t >= Z[id]) continue;
        var px = CX + dx * t, py = CY + dy * t, pz = CZ + dz * t, nx = (px - bx) / R, ny = (py - by) / R, nz = pz / R;
        var ndv = -(nx * dx + ny * dy + nz * dz);
        trace(px, py, pz, dx + 2 * ndv * nx, dy + 2 * ndv * ny, dz + 2 * ndv * nz, k);
        // a mirror with a satin sheen: the reflection, plus the key light wrapped round the ball
        var f = 1 - ndv, fr = f * f; fr = fr * fr * f * (0.4 + 0.6 * km);
        var nl = nx * LX + ny * LY + nz * LZ, df = (kd + 0.42 * km) * (0.16 + 0.84 * (nl > 0 ? nl : 0)) + km * (0.13 + 0.07 * ny + 0.3 * f * f * f) + fl, mk = km * 0.7 * (1 - fr);
        _r = _r * (tr * mk + fr) + tr * df; _g = _g * (tg * mk + fr) + tg * df; _b = _b * (tb * mk + fr) + tb * df;
        put(id, 1, NR - 1, t);
        if (ndv < 0.2 && g.code[id]) {
          // the silhouette: a glyph that follows the outline
          var sx = nx * RX + nz * RZ, sy = nx * UX + ny * UY + nz * UZ, ax = Math.abs(sx) * g.ch, ay = Math.abs(sy) * g.cw;
          g.code[id] = ax > 2.2 * ay ? (sx < 0 ? G_LP : G_RP) : ay > 2.2 * ax ? (sy > 0 ? G_DASH : G_US) : (sx * sy > 0 ? G_BS : G_SL);
        }
      }
    }
  }
}

function passFrame() {
  var g = G, W = g.w, H = g.h, DXa = g.dx, DYa = g.dy, DZa = g.dz, Z = g.z, ra2 = FR * FR;
  for (var k = 0; k < CAPS.length; k++) {
    var c = CAPS[k], ax = c[0], ay = c[1], az = c[2], bax = c[3] - ax, bay = c[4] - ay, baz = c[5] - az;
    project(ax, ay, az);
    var x0 = _sx, y0 = _sy, v0 = _vz;
    project(c[3], c[4], c[5]);
    var pad = FL * FR / Math.max(0.5, Math.min(v0, _vz)) + 2;
    var i0 = Math.max(0, Math.floor((Math.min(x0, _sx) - pad) / g.cw)), i1 = Math.min(W - 1, Math.ceil((Math.max(x0, _sx) + pad) / g.cw));
    var j0 = Math.max(0, Math.floor((Math.min(y0, _sy) - pad) / g.ch)), j1 = Math.min(H - 1, Math.ceil((Math.max(y0, _sy) + pad) / g.ch));
    var oax = CX - ax, oay = CY - ay, oaz = CZ - az, baba = bax * bax + bay * bay + baz * baz;
    var baoa = bax * oax + bay * oay + baz * oaz, oaoa = oax * oax + oay * oay + oaz * oaz;
    var cq = baba * oaoa - baoa * baoa - ra2 * baba;
    for (var j = j0; j <= j1; j++) {
      for (var i = i0, id = j * W + i0; i <= i1; i++, id++) {
        var dx = DXa[id], dy = DYa[id], dz = DZa[id];
        var bard = bax * dx + bay * dy + baz * dz, rdoa = dx * oax + dy * oay + dz * oaz;
        var a = baba - bard * bard, b = baba * rdoa - baoa * bard, h = b * b - a * cq;
        if (h < 0) continue;
        var t = (-b - Math.sqrt(h)) / a, y = baoa + t * bard;
        if (y <= 0 || y >= baba) {
          var ex = y <= 0 ? oax : oax - bax, ey = y <= 0 ? oay : oay - bay, ez = y <= 0 ? oaz : oaz - baz;
          b = dx * ex + dy * ey + dz * ez; h = b * b - (ex * ex + ey * ey + ez * ez - ra2);
          if (h <= 0) continue;
          t = -b - Math.sqrt(h); y = y <= 0 ? 0 : baba;
        }
        if (t <= 0 || t >= Z[id]) continue;
        var hh = y / baba, px = CX + dx * t - ax - bax * hh, py = CY + dy * t - ay - bay * hh, pz = CZ + dz * t - az - baz * hh;
        var nx = px / FR, ny = py / FR, nz = pz / FR, ndv = -(nx * dx + ny * dy + nz * dz);
        var df = Math.max(0, nx * LX + ny * LY + nz * LZ);
        var sp = (dx + 2 * ndv * nx) * LX + (dy + 2 * ndv * ny) * LY + (dz + 2 * ndv * nz) * LZ; sp = sp > 0 ? sp * sp : 0; sp *= sp; sp *= sp;
        var l = 0.3 + 0.6 * df + 0.2 * (1 - ndv), w = sp * 0.9;
        _r = P[O_FR] * l + w; _g = P[O_FR + 1] * l + w; _b = P[O_FR + 2] * l + w;
        put(id, M0, NM - 1, t);
      }
    }
  }
}

// a line in space, one glyph per cell it crosses, behind whatever is nearer
function stroke(x0, y0, z0, x1, y1, z1, r, gg, b) {
  var g = G;
  project(x0, y0, z0);
  var ax = _sx, ay = _sy, ad = _dist, av = _vz;
  project(x1, y1, z1);
  if (av < 0.3 || _vz < 0.3) return;
  var ddx = (_sx - ax) / g.cw, ddy = (_sy - ay) / g.ch, n = Math.ceil(Math.max(Math.abs(ddx), Math.abs(ddy))) + 1;
  if (n > 2000) return;
  var adx = Math.abs(ddx), ady = Math.abs(ddy);
  var code = ady > 2 * adx ? G_PIPE : adx > 2 * ady ? G_DASH : ddx * ddy < 0 ? G_SL : G_BS;
  for (var q = 0; q <= n; q++) {
    var f = q / n, ci2 = Math.floor((ax + (_sx - ax) * f) / g.cw), rj = Math.floor((ay + (_sy - ay) * f) / g.ch);
    if (ci2 < 0 || ci2 >= g.w || rj < 0 || rj >= g.h) continue;
    var id = rj * g.w + ci2, d = ad + (_dist - ad) * f - 0.04;
    if (d < g.z[id]) { g.code[id] = code; g.r[id] = r; g.g[id] = gg; g.b[id] = b; g.z[id] = d; }
  }
}

function passStrings() {
  var th = S.th;
  for (var k = 0; k < N; k++) {
    var s = Math.sin(th[k]), c = Math.cos(th[k]), tx = S.bx[k] - R * 0.97 * s, ty = S.by[k] + R * 0.97 * c;
    stroke(PIV[k], RAIL_Y, -RAIL_Z, tx, ty, 0, 215, 220, 235);
    stroke(PIV[k], RAIL_Y, RAIL_Z, tx, ty, 0, 215, 220, 235);
  }
}

function passSparks() {
  var g = G, sp = S.sp;
  for (var i = 0; i < 64; i++) {
    var o = i * 7, life = sp[o + 6];
    if (life <= 0 || sp[o + 1] < 0) continue;
    project(sp[o], sp[o + 1], sp[o + 2]);
    if (_vz < 0.3) continue;
    var c = Math.floor(_sx / g.cw), rj = Math.floor(_sy / g.ch);
    if (c < 0 || c >= g.w || rj < 0 || rj >= g.h) continue;
    var id = rj * g.w + c;
    if (_dist - 0.3 >= g.z[id]) continue;
    g.code[id] = life > 0.25 ? G_STAR : life > 0.12 ? G_PLUS : G_DOT;
    g.r[id] = 255; g.g[id] = 215 + 40 * Math.min(1, life * 3); g.b[id] = 120 + 135 * Math.min(1, life * 2.5); g.z[id] = _dist - 0.3;
  }
}

// ---- input -----------------------------------------------------------------------------
function zoomAbout(px, py, k) {
  var z1 = clamp(S.zoom * k, 0.6, 7); k = z1 / S.zoom; S.zoom = z1;
  S.offX = px + (S.offX - px) * k; S.offY = py + (S.offY - py) * k;
  clampOff();
}
function clampOff() {
  var m = Math.max(0, S.zoom - 1) * 0.55, mx = G.w * G.cw * m, my = G.h * G.ch * m;
  S.offX = clamp(S.offX, -mx, mx); S.offY = clamp(S.offY, -my, my);
}
// client px -> px from the middle of the grid
function relX(x) { return x - G.w * G.cw / 2; }
function relY(y) { return y - state.NAV_H - G.h * G.ch / 2; }
function onWheel(e) {
  if (state.currentMode !== MODE || !S || !G) return;
  e.preventDefault();
  zoomAbout(relX(e.clientX), relY(e.clientY), Math.exp(-e.deltaY * 0.0016));
  S.userAt = S.time;
}
function pinchRead(e) {
  var a = e.touches[0], b = e.touches[1];
  return [Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), relX((a.clientX + b.clientX) / 2), relY((a.clientY + b.clientY) / 2)];
}
function onTouchStart(e) {
  if (state.currentMode !== MODE || !G || e.touches.length < 2) return;
  var p = pinchRead(e); pinchD = p[0]; pinchX = p[1]; pinchY = p[2]; pinchUntil = state.time + 0.4;
}
function onTouchMove(e) {
  if (state.currentMode !== MODE || !S || !G || e.touches.length < 2 || pinchD <= 0) return;
  var p = pinchRead(e);
  S.offX += p[1] - pinchX; S.offY += p[2] - pinchY;
  zoomAbout(p[1], p[2], p[0] / pinchD);
  pinchD = p[0]; pinchX = p[1]; pinchY = p[2]; pinchUntil = state.time + 0.4;
  S.userAt = S.time; S.yawV = 0; S.pitchV = 0;
}
function onTouchEnd(e) {
  if (e.touches.length < 2) { if (pinchD > 0) pinchUntil = state.time + 0.4; pinchD = 0; }
}
function listen(on) {
  var cv = state.canvas;
  if (!cv || on === listening) return;
  var f = on ? 'addEventListener' : 'removeEventListener';
  cv[f]('wheel', onWheel, on ? { passive: false } : undefined);
  cv[f]('touchstart', onTouchStart, on ? { passive: true } : undefined);
  cv[f]('touchmove', onTouchMove, on ? { passive: true } : undefined);
  cv[f]('touchend', onTouchEnd);
  cv[f]('touchcancel', onTouchEnd);
  listening = on;
}

// the ball under a point of the grid (px from its top-left), or -1; fingers get some slack
function pick(px, py) {
  var u = px - OX, v = OY - py;
  var dx = FX * FL + RX * u + UX * v, dy = FY * FL + UY * v, dz = FZ * FL + RZ * u + UZ * v, inv = 1 / Math.hypot(dx, dy, dz);
  dx *= inv; dy *= inv; dz *= inv;
  var slack = R * (1.3 + 0.5 / S.zoom), best = 1e9, hit = -1;
  for (var k = 0; k < N; k++) {
    var ox = CX - S.bx[k], oy = CY - S.by[k], b = ox * dx + oy * dy + CZ * dz, miss = ox * ox + oy * oy + CZ * CZ - b * b;
    if (miss < slack * slack && miss + b * 1e-3 < best) { best = miss + b * 1e-3; hit = k; }
  }
  return hit;
}
function tapAt(px, py) {
  var k = pick(px, py);
  S.userAt = S.time;
  if (k < 0) { S.finFrom.set(P); S.fin = (S.fin + 1) % FIN.length; S.finT = 0; return; }
  var mid = (N - 1) / 2, dir = k < mid ? -1 : k > mid ? 1 : 0;
  if (!dir) {
    // the middle ball goes to the side of it that was tapped
    project(S.bx[k], S.by[k], 0);
    dir = (px - _sx) * RX >= 0 ? 1 : -1;
  }
  if (dir < 0) lift(0, k, -1); else lift(k, N - 1, 1);
}

function input(dt) {
  if (state.currentMode !== MODE) return;
  var free = pinchD <= 0 && state.time > pinchUntil;
  if (pointer.clicked) {
    pointer.clicked = false;
    if (free) tapAt(pointer.x, pointer.y - state.NAV_H);
  }
  if (pointer.down && free) {
    var k = DIST / (FL * 3.4), a = 1 - Math.exp(-14 * dt), vy = 0, vp = 0;
    if (dragging && dt > 0) {
      var dx = pointer.x - lastPX, dy = pointer.y - lastPY;
      if (dx || dy) {
        S.yaw -= dx * k; S.pitch = clamp(S.pitch + dy * k, 0.03, 1.45);
        vy = -dx * k / dt; vp = dy * k / dt; S.userAt = S.time;
      }
    }
    S.yawV += (clamp(vy, -8, 8) - S.yawV) * a; S.pitchV += (clamp(vp, -4, 4) - S.pitchV) * a;
    S.held = true;
    dragging = true; lastPX = pointer.x; lastPY = pointer.y;
  } else {
    if (S.held) {
      // let go: a flick keeps spinning and settles into the idle turn that way round
      S.held = false;
      if (Math.abs(S.yawV) > 0.25) { S.idleDir = S.yawV > 0 ? 1 : -1; S.idleAt = 0; } else { S.yawV = 0; S.idleAt = S.time + 3; }
    }
    dragging = false;
    var goal = S.time > S.idleAt ? 0.11 * S.idleDir : 0;
    S.yawV += (goal - S.yawV) * (1 - Math.exp(-1.25 * dt)); S.pitchV *= Math.exp(-5 * dt);
    S.yaw += S.yawV * dt;
    S.pitch += S.pitchV * dt;
    if (S.pitch < 0.03 || S.pitch > 1.45) { S.pitch = clamp(S.pitch, 0.03, 1.45); S.pitchV = 0; }
  }
}

// ---- lifecycle -------------------------------------------------------------------------
function fontScale() {
  var base = Math.max(10, Math.min(16, window.innerWidth / 70));      // canvas.js's default size
  // (window.__cradlePx: a test harness pins the CSS size, to get a phone's grid at 1x)
  return (window.__cradlePx || clamp(GLYPH_PX / (state.dpr || 1), FONT_MIN, FONT_MAX)) / base;
}

function initCradle() {
  state.GLYPH_WEIGHT = WEIGHT;
  state.FONT_MIN = FONT_MIN;
  var k = fontScale();
  if (state.FONT_SCALE !== k) { state.FONT_SCALE = k; resize(); }
  G = buildGrid();
  if (!S) {
    S = newSim();
    lift(0, 0, -1);
    for (var q = 0; q < 240; q++) simStep(SUB);      // the first frame is mid-swing
  }
  S.lastT = state.time;
  clampOff();
  dragging = false; pinchD = 0;
  stat.n = 0; stat.worst = 0; stat.slow = 0; stat.gap = 0;
  listen(true);
  // test hook: stats; reset() restarts the fps count; run(sec) fast-forwards; tap(k) pulls ball k;
  // view(yaw, pitch, zoom) sets the camera; fin(k) sets the finish
  window.__cradle = function () {
    return S && G && {
      cols: G.w, rows: G.h, cells: G.n, chars: stat.chars, font: state.FONT_SIZE, cw: G.cw, ch: G.ch,
      frameMs: +stat.frame.toFixed(2), worstMs: +stat.worst.toFixed(2),
      fps: stat.n > 1 ? +((stat.n - 1) * 1000 / (stat.last - stat.t0)).toFixed(1) : 0, frames: stat.n, slowFrames: stat.slow, worstGapMs: +stat.gap.toFixed(1),
      sinceMs: +(stat.last - stat.t0).toFixed(0), yaw: +S.yaw.toFixed(3), pitch: +S.pitch.toFixed(3), zoom: +S.zoom.toFixed(3), fin: S.fin, hits: S.hits,
      th: Array.prototype.map.call(S.th, function (v) { return +v.toFixed(3); }), lifting: !!S.lift
    };
  };
  window.__cradle.reset = function () { stat.n = 0; stat.worst = 0; stat.slow = 0; stat.gap = 0; };
  window.__cradle.run = function (sec) { for (var q = Math.round(sec * 240); q > 0 && S; q--) simStep(SUB); };
  window.__cradle.still = function () { for (var q = 0; q < N; q++) { S.th[q] = 0; S.om[q] = 0; S.kin[q] = 0; } S.lift = null; };
  window.__cradle.tap = function (k) { S.userAt = S.time; return k < (N - 1) / 2 ? lift(0, k, -1) : lift(k, N - 1, 1); };
  window.__cradle.view = function (yaw, pitch, zoom) { S.yaw = yaw; S.pitch = pitch; if (zoom) { S.zoom = zoom; clampOff(); } S.yawV = 0; S.idleAt = 1e9; };
  window.__cradle.fin = function (k) { S.finFrom.set(P); S.fin = k % FIN.length; S.finT = 0; };
  // bench(n): ms per frame of each scene pass (no drawing), averaged over n runs
  window.__cradle.bench = function (n) {
    var fs = [passFloor, passFrame, passBalls, passStrings, passSparks], out = {}, tot = 0;
    setCamera(); frameConsts();
    for (var q = 0; q < fs.length; q++) {
      var t = performance.now();
      for (var w = 0; w < n; w++) fs[q]();
      t = (performance.now() - t) / n; tot += t; out[fs[q].name] = +t.toFixed(2);
    }
    out.total = +tot.toFixed(2);
    return out;
  };
  // rows(): the background alone (floor + backdrop), per row: [share of cells with a glyph, mean light, ray dy];
  // flat = the floor without its tiles and shadows, so any step left is the backdrop's own
  window.__cradle.rows = function (flat) {
    setCamera(); frameConsts(); FLAT = !!flat; passFloor(); FLAT = false;
    for (var out = [], j = 0, id = 0; j < G.h; j++) {
      for (var i = 0, n = 0, l = 0; i < G.w; i++, id++) if (G.code[id]) { n++; l += Math.max(G.r[id], G.g[id], G.b[id]); }
      out.push([n / G.w, l / G.w / 255, G.dy[id - (G.w >> 1)]]);
    }
    return out;
  };
  window.__cradle.ball = function (k) { setCamera(); project(S.bx[k], S.by[k], 0); return [_sx, _sy + state.NAV_H]; };
}

function cleanupCradle() {
  state.GLYPH_WEIGHT = 0;
  state.FONT_MIN = 0;
  if (state.FONT_SCALE !== 1) { state.FONT_SCALE = 1; resize(); }
  listen(false);
  G = null; S = null;
  delete window.__cradle;
}

function renderCradle() {
  clearCanvas();
  if (!G || !S || G.w !== state.COLS || G.h !== state.ROWS || G.cw !== state.CHAR_W) initCradle();
  var t0 = performance.now();
  if (stat.n === 0) stat.t0 = t0; else { var gap = t0 - stat.last; if (gap > 25) stat.slow++; if (gap > stat.gap) stat.gap = gap; }
  stat.n++; stat.last = t0;
  var now = state.time;
  if (now < S.lastT) S.lastT = now;
  var dt = Math.min(now - S.lastT, 0.1), i; S.lastT = now;

  setCamera();
  input(dt);
  S.acc += dt;
  var steps = 0;
  while (S.acc >= SUB && steps < 20) { simStep(SUB); S.acc -= SUB; steps++; }
  if (S.acc >= SUB) S.acc = 0;
  for (i = 0; i < N; i++) S.flash[i] *= Math.exp(-9 * dt);
  if (S.finT < 1) {
    S.finT = Math.min(1, S.finT + dt / 0.7);
    var f = S.finT * S.finT * (3 - 2 * S.finT), A = S.finFrom, B = FIN[S.fin];
    for (i = 0; i < NP; i++) P[i] = A[i] + (B[i] - A[i]) * f;
  }
  place();
  setCamera();
  frameConsts();

  passFloor();
  passFrame();
  passBalls();
  passStrings();
  passSparks();

  var g = G, W = g.w, H = g.h, code = g.code, cr = g.r, cg = g.g, cb = g.b, id = 0, n = 0, c;
  for (var j = 0; j < H; j++) {
    for (i = 0; i < W; i++, id++) {
      c = code[id];
      if (c) { drawChar(CH[c], i, j, cr[id], cg[id], cb[id], 1); n++; }
    }
  }
  stat.chars = n;
  var fr = performance.now() - t0;
  stat.frame += (fr - stat.frame) * 0.05;
  if (fr > stat.worst) stat.worst = fr;
}

registerMode(MODE, { init: initCradle, render: renderCradle, cleanup: cleanupCradle });
