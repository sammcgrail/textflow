import { clearCanvas, drawChar } from '../core/draw.js';
import { pointer } from '../core/pointer.js';
import { registerMode } from '../core/registry.js';
import { state } from '../core/state.js';
import { resize } from '../core/canvas.js';

// lavalamp3d: a 3D lava lamp drawn entirely from characters on the text grid.
//   picture: every cell casts one ray into a lamp built from maths: a brushed-metal base and
//            cap (surfaces of revolution), a glass bottle, and inside it wax blobs that are a
//            smooth-min distance field of spheres (so they neck, merge and pinch apart). The
//            ray is sphere-traced on the CPU; the surface normal, the heater bulb below, a key
//            light, a fresnel rim and the depth of liquid in front give a brightness, and the
//            brightness picks the glyph from a density ramp. Colour is per cell: wax runs from
//            its cool to its hot colour by temperature, the liquid is tinted and glows around
//            the wax, the glass has its own highlights, the wall and table catch the glow.
//            There is no shader and no image: all of it is drawChar.
//   physics: every blob carries a temperature. The heater at the bottom warms it, the top
//            cools it, buoyancy follows (T - 0.5) along "up" (which leans when the lamp is
//            tilted). Blobs cohere, trade heat, merge (volumes add), split, and are born from
//            and sink back into the wax pool on the floor.
//   input  : tap wax to heat it, tap the liquid to drop in a blob, tap outside the lamp for
//            the next palette; drag tilts the lamp, turns it and stirs the wax under the
//            finger; pinch / wheel zooms.
//   speed  : only cells inside the glass march, and only against the blobs whose tile they
//            fall in (a coarse grid in lamp space), so a frame is a few ms of script.

var MODE = 'lavalamp3d';
var RAMP = '$QB%8&0#@oauenjzt[]{}<>rcvx+=1il!;:,';
var MAXB = 18;                 // 2 pinned pools + up to 16 free blobs
var KS = 0.12, KQ = 0.25 / KS; // smooth-min width
var Y0 = 0.95, Y1 = 2.85;      // glass floor and ceiling (lamp units; the lamp stands on y = 0)
var TOP = 3.22;
var WALL = 0.028;              // glass thickness
var HX = 0.6, TW = 12, TH = 20, TC = 10; // tiles: u in -HX..HX, v in 0.9..2.9, up to TC blobs each
var STEP = 1 / 60;
var YAW_IDLE = 0.12, YAW_MAX = 16;   // rad/s: the idle turn, and the fastest a flick can spin it
var TILT_W = 9;                     // the lean's spring, rad/s: upright again in about 0.7 s

function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
function smooth(a, b, x) { x = clamp((x - a) / (b - a), 0, 1); return x * x * (3 - 2 * x); }
function hash(a, b) { var v = Math.sin(a * 127.1 + b * 311.7) * 43758.5453; return v - Math.floor(v); }

//             wax hot            wax cool           liquid top         liquid bottom      glow
var PALETTES = [
  [[1.00, 0.62, 0.12], [0.92, 0.12, 0.14], [0.20, 0.07, 0.42], [0.50, 0.10, 0.30], [1.00, 0.45, 0.18]],
  [[0.30, 1.00, 0.88], [0.10, 0.36, 0.98], [0.06, 0.10, 0.40], [0.08, 0.30, 0.55], [0.30, 0.80, 1.00]],
  [[1.00, 0.50, 0.74], [0.62, 0.14, 0.86], [0.12, 0.07, 0.38], [0.36, 0.08, 0.50], [1.00, 0.40, 0.80]],
  [[0.90, 1.00, 0.28], [0.12, 0.74, 0.38], [0.02, 0.18, 0.26], [0.06, 0.36, 0.32], [0.70, 1.00, 0.40]],
  [[1.00, 0.86, 0.30], [0.98, 0.30, 0.08], [0.28, 0.08, 0.12], [0.50, 0.14, 0.07], [1.00, 0.62, 0.20]],
  [[0.82, 0.72, 1.00], [0.30, 0.32, 0.96], [0.06, 0.14, 0.34], [0.12, 0.30, 0.50], [0.62, 0.72, 1.00]],
];
var PAL_HOLD = 22, PAL_FADE = 8;
var PC = [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]];

// ---- tables ------------------------------------------------------------------------
// glyph by brightness (the ramp runs dense -> light)
var LUT = new Uint8Array(257);
(function () {
  for (var i = 0; i <= 256; i++) {
    var q = (Math.pow(1 - i / 256, 1.3) * (RAMP.length - 1)) | 0;
    LUT[i] = RAMP.charCodeAt(clamp(q, 0, RAMP.length - 1));
  }
})();
var METAL = [46, 58, 59, 33, 124, 124, 73, 72, 35, 35, 77];   // . : ; ! | | I H # # M: brushed, mostly upright strokes
var CH = [];
for (var ci = 0; ci < 128; ci++) CH[ci] = String.fromCharCode(ci);

// the lamp's silhouette: radius and slope by height, 0..TOP
var NP = 512, PR = new Float32Array(NP + 1), PD = new Float32Array(NP + 1);
(function () {
  var pts = [[0, 0.47], [0.05, 0.46], [0.40, 0.215], [0.46, 0.215], [0.93, 0.50], [Y0, 0.515],
    [1.12, 0.548], [1.30, 0.56], [1.50, 0.548], [Y1, 0.275], [Y1 + 0.001, 0.295], [TOP, 0.215]];
  var i, j, v;
  for (i = 0; i <= NP; i++) {
    v = i / NP * TOP;
    for (j = 0; j < pts.length - 2 && v > pts[j + 1][0]; j++) { /* find the span */ }
    var a = pts[j], b = pts[j + 1];
    PR[i] = a[1] + (b[1] - a[1]) * clamp((v - a[0]) / (b[0] - a[0]), 0, 1);
  }
  // round the glass's shoulder (the metal keeps its creases)
  var g0 = Math.ceil(Y0 / TOP * NP) + 1, g1 = Math.floor(Y1 / TOP * NP) - 1, tmp = new Float32Array(NP + 1);
  for (var pass = 0; pass < 40; pass++) {
    for (i = g0 + 1; i < g1; i++) tmp[i] = (PR[i - 1] + PR[i] * 2 + PR[i + 1]) * 0.25;
    for (i = g0 + 1; i < g1; i++) PR[i] = tmp[i];
  }
  for (i = 0; i <= NP; i++) PD[i] = (PR[Math.min(i + 1, NP)] - PR[Math.max(i - 1, 0)]) / (2 * TOP / NP);
})();
function glassR(y) { return PR[clamp((y / TOP * NP) | 0, 0, NP)] - WALL; }

// ---- state -------------------------------------------------------------------------
var G = null;   // grid buffers (rebuilt on resize)
var S = null;   // simulation (survives resize)
var listening = false, userZoom = 1, zoomIdle = 0, pinch0 = 0, pinchZ0 = 1, pinchUntil = 0;
var perf = { ms: 0, chars: 0 };

// blobs, world space (x, z across; y up the lamp) and view space (after the lamp's turn)
var bx = new Float32Array(MAXB), by = new Float32Array(MAXB), bz = new Float32Array(MAXB);
var bvx = new Float32Array(MAXB), bvy = new Float32Array(MAXB), bvz = new Float32Array(MAXB);
var br = new Float32Array(MAXB), bg = new Float32Array(MAXB), bT = new Float32Array(MAXB);
var bAge = new Float32Array(MAXB), bPh = new Float32Array(MAXB), bFlash = new Float32Array(MAXB);
var bM = new Uint8Array(MAXB);   // 1 warming, 0 cooling
var bK = new Uint8Array(MAXB);   // 0 free slot, 1 blob, 2 pinned pool, 3 sinking back into the pool
var VX = new Float32Array(MAXB), VY = new Float32Array(MAXB), VZ = new Float32Array(MAXB), VR = new Float32Array(MAXB);
var TL = new Uint8Array(TW * TH * TC), TN = new Uint8Array(TW * TH);
var cO = 0, cN = 0;              // the tile the current ray reads

var NBUB = 30;
var ux = new Float32Array(NBUB), uy = new Float32Array(NBUB), uz = new Float32Array(NBUB), us = new Float32Array(NBUB);

function addBlob(x, y, z, r, T, grow) {
  for (var i = 2; i < MAXB; i++) {
    if (bK[i]) continue;
    bK[i] = 1; bx[i] = x; by[i] = y; bz[i] = z; bvx[i] = 0; bvy[i] = 0; bvz[i] = 0;
    br[i] = r; bg[i] = grow; bT[i] = T; bM[i] = T > 0.5 ? 1 : 0; bAge[i] = 0; bPh[i] = Math.random() * 6.283; bFlash[i] = 0;
    return i;
  }
  return -1;
}
function countFree() { var n = 0; for (var i = 2; i < MAXB; i++) if (bK[i] === 1) n++; return n; }

function newSim() {
  var i;
  bK.fill(0);
  // the wax pool on the floor and the cool cap under the lid: big spheres mostly outside the glass
  bK[0] = 2; bx[0] = 0; by[0] = Y0 - 0.34; bz[0] = 0; br[0] = 0.56; bg[0] = 1; bT[0] = 0.95;
  bK[1] = 2; bx[1] = 0; by[1] = Y1 + 0.13; bz[1] = 0; br[1] = 0.25; bg[1] = 1; bT[1] = 0.2;
  for (i = 0; i < 9; i++) {
    var y = Y0 + 0.2 + (Y1 - Y0 - 0.45) * (i + Math.random() * 0.6) / 9;
    var R = glassR(y) * 0.55, a = Math.random() * 6.283;
    addBlob(Math.cos(a) * R * Math.random(), y, Math.sin(a) * R * Math.random(), 0.085 + Math.random() * 0.075, Math.random() < 0.5 ? 0.1 + Math.random() * 0.25 : 0.7 + Math.random() * 0.3, 1);
  }
  for (i = 0; i < NBUB; i++) resetBubble(i, true);
  return {
    t: 0, acc: 0, lastT: state.time,
    yaw: 0.4, yawV: YAW_IDLE, tilt: 0, tiltV: 0, tiltGoal: 0,
    pal: 0, palTarget: 0, palHold: PAL_HOLD,
    spawn: 2, heat: 0.5,
    drag: { on: false, u: 0, v: 0, vu: 0, vv: 0, px: 0, py: 0, pvx: 0, pvy: 0 },
  };
}
function resetBubble(i, anywhere) {
  var y = anywhere ? Y0 + Math.random() * (Y1 - Y0) : Y0 + 0.15 + Math.random() * 0.2;
  var R = glassR(y) * 0.9 * Math.sqrt(Math.random()), a = Math.random() * 6.283;
  ux[i] = Math.cos(a) * R; uy[i] = y; uz[i] = Math.sin(a) * R; us[i] = 0.08 + Math.random() * 0.16;
}

// ---- physics -----------------------------------------------------------------------
function simStep() {
  var s = S, dt = STEP, i, j, t = s.t;
  var cy = Math.cos(s.yaw), sy = Math.sin(s.yaw);
  // "up" leans against the tilt: view space (-sin, cos, 0), turned back into the lamp's frame
  var upv = -Math.sin(s.tilt), upy = Math.cos(s.tilt);
  var upx = upv * cy, upz = -upv * sy;
  var d = s.drag, heat = 0, nfree = 0;

  for (i = 2; i < MAXB; i++) {
    if (!bK[i]) continue;
    var y = by[i], T = bT[i];
    bAge[i] += dt;
    if (bK[i] === 1) { bg[i] = Math.min(1, bg[i] + dt / 1.4); nfree++; heat += T; }
    else { bg[i] -= dt / 1.6; if (bg[i] <= 0.05) { bK[i] = 0; continue; } }
    bFlash[i] *= Math.exp(-2.5 * dt);
    var r = br[i] * bg[i];

    // heat: the bulb below, the cold lid above, the room in between
    var hb = smooth(Y0 + 0.55, Y0 + 0.05, y), ht = smooth(Y1 - 0.62, Y1 - 0.12, y);
    // each blob is either warming (bound for the top) or cooling (bound for the floor), and only
    // changes its mind at the far end: without that it finds the height where it is neutral and
    // hangs there for good
    if (y > Y1 - 0.34 - r) bM[i] = 0; else if (y < Y0 + 0.2 + r * 0.5) bM[i] = 1;
    var rate = 0.65 + 0.7 * (bPh[i] / 6.283);   // no two blobs keep the same time
    if (bM[i]) T += (1.08 - T) * (0.04 + hb * 0.42) * rate * dt;
    else T += (-0.08 - T) * (0.04 + ht * 0.36) * rate * dt;
    bT[i] = T;

    var b = 0.62 * (T - 0.5) * 2;
    var ax = upx * b + 0.045 * Math.sin(t * 0.53 + bPh[i]);
    var ay = upy * b;
    var az = upz * b + 0.045 * Math.cos(t * 0.47 + bPh[i] * 1.7);

    // the pool holds on to wax until it is properly hot; the cap does the same until it is cold
    var holdB = smooth(Y0 + 0.3, Y0 + 0.08, y) * (1 - smooth(0.74, 0.9, T));
    var holdT = smooth(Y1 - 0.36, Y1 - 0.12, y) * smooth(0.12, 0.28, T);
    if (ay > 0 && holdB > 0) { ay *= 1 - holdB; ay -= bvy[i] * 5 * holdB; }
    if (ay < 0 && holdT > 0) { ay *= 1 - holdT; ay -= bvy[i] * 5 * holdT; }

    // glass: wall, floor, lid
    var rho = Math.sqrt(bx[i] * bx[i] + bz[i] * bz[i]), lim = glassR(y) - r * 0.92;
    if (lim < 0.01) lim = 0.01;
    if (rho > lim) { var push = (rho - lim) * 30 / (rho + 1e-5); ax -= bx[i] * push; az -= bz[i] * push; }
    var fl = Y0 + r * 0.25, tp = Y1 - r * 0.55;
    if (y < fl) ay += (fl - y) * 30;
    if (y > tp) ay -= (y - tp) * 30;

    // neighbours: soft contact, a little cohesion, shared heat
    for (j = 2; j < MAXB; j++) {
      if (j === i || bK[j] !== 1) continue;
      var dx = bx[j] - bx[i], dy = by[j] - by[i], dz = bz[j] - bz[i];
      var dd = Math.sqrt(dx * dx + dy * dy + dz * dz) + 1e-5, rest = (r + br[j] * bg[j]) * 0.86;
      if (dd < rest + 0.1) {
        var f = dd < rest ? -(rest - dd) * 9 : (dd - rest) * 0.25 * (1 - (dd - rest) / 0.1);
        f *= br[j] * br[j] / (br[i] * br[i] + br[j] * br[j]) * 2;
        ax += dx / dd * f; ay += dy / dd * f; az += dz / dd * f;
      }
    }

    // a finger stirs what is under it (view space x/y -> lamp x/z)
    if (d.on) {
      var vx0 = bx[i] * cy - bz[i] * sy, qx = vx0 - d.u, qy = y - d.v, q2 = qx * qx + qy * qy;
      if (q2 < 0.16) {
        var w = (1 - q2 / 0.16) * Math.min(1, 7 * dt);
        var cvx = bvx[i] * cy - bvz[i] * sy, dvx = (d.vu - cvx) * w;
        bvx[i] += dvx * cy; bvz[i] -= dvx * sy; bvy[i] += (d.vv - bvy[i]) * w;
      }
    }

    var dr = Math.exp(-2.3 * dt);
    bvx[i] = (bvx[i] + ax * dt) * dr; bvy[i] = (bvy[i] + ay * dt) * dr; bvz[i] = (bvz[i] + az * dt) * dr;
    bx[i] += bvx[i] * dt; by[i] += bvy[i] * dt; bz[i] += bvz[i] * dt;
  }
  s.heat += ((nfree ? heat / nfree : 0.5) - s.heat) * 0.02;

  // merge (volumes add), split, sink into the pool, bud from the pool
  for (i = 2; i < MAXB; i++) {
    if (bK[i] !== 1 || bAge[i] < 3) continue;
    for (j = i + 1; j < MAXB; j++) {
      if (bK[j] !== 1 || bAge[j] < 3) continue;
      var mx = bx[j] - bx[i], my = by[j] - by[i], mz = bz[j] - bz[i], rs = br[i] + br[j];
      if (mx * mx + my * my + mz * mz < rs * rs * 0.36 && nfree > 5 && Math.random() < 0.25 * dt) {
        var vi = br[i] * br[i] * br[i], vj = br[j] * br[j] * br[j], vt = vi + vj, wi = vi / vt, wj = vj / vt;
        bx[i] = bx[i] * wi + bx[j] * wj; by[i] = by[i] * wi + by[j] * wj; bz[i] = bz[i] * wi + bz[j] * wj;
        bvx[i] = bvx[i] * wi + bvx[j] * wj; bvy[i] = bvy[i] * wi + bvy[j] * wj; bvz[i] = bvz[i] * wi + bvz[j] * wj;
        bT[i] = bT[i] * wi + bT[j] * wj; if (wj > wi) bM[i] = bM[j]; br[i] = Math.min(0.27, Math.cbrt(vt)); bK[j] = 0; nfree--;
      }
    }
    if (br[i] > 0.17 && nfree < MAXB - 3 && (br[i] > 0.215 || Math.random() < 0.2 * dt)) {
      var k = 0.35 + Math.random() * 0.3, v3 = br[i] * br[i] * br[i], a = Math.random() * 6.283, e = br[i] * 0.45;
      var ox = Math.cos(a) * e * 0.6, oy = (Math.random() < 0.5 ? -1 : 1) * e, oz = Math.sin(a) * e * 0.6;
      var n = addBlob(bx[i] + ox, by[i] + oy, bz[i] + oz, Math.cbrt(v3 * k), bT[i] + 0.06, 1);
      if (n >= 0) {
        br[i] = Math.cbrt(v3 * (1 - k)); bx[i] -= ox; by[i] -= oy; bz[i] -= oz; bAge[i] = 0;
        bvx[n] = bvx[i] + ox; bvy[n] = bvy[i] + oy * 1.5; bvz[n] = bvz[i] + oz; bM[n] = bM[i]; bT[i] -= 0.06; nfree++;
      }
    }
    if (nfree > 10 && by[i] < Y0 + 0.14 && bT[i] < 0.55 && Math.random() < 0.4 * dt) { bK[i] = 3; nfree--; }
  }
  s.spawn -= dt;
  if (s.spawn <= 0 && nfree < 9) {
    var sa = Math.random() * 6.283, sr = Math.random() * 0.2;
    addBlob(Math.cos(sa) * sr, Y0 + 0.02, Math.sin(sa) * sr, 0.09 + Math.random() * 0.07, 0.93, 0.25);
    s.spawn = 2.5 + Math.random() * 4;
  }
  // the pool breathes
  br[0] = 0.56 + 0.012 * Math.sin(t * 0.8); bx[0] = 0.03 * Math.sin(t * 0.31); bz[0] = 0.03 * Math.cos(t * 0.27);

  // bubbles
  for (i = 0; i < NBUB; i++) {
    uy[i] += us[i] * dt;
    ux[i] += 0.02 * Math.sin(t * 2.1 + i * 1.9) * dt; uz[i] += 0.02 * Math.cos(t * 1.7 + i * 2.3) * dt;
    if (uy[i] > Y1 - 0.06 || ux[i] * ux[i] + uz[i] * uz[i] > Math.pow(glassR(uy[i]) - 0.02, 2)) resetBubble(i, false);
  }

  // the lamp itself: it turns slowly; a flick spins it and the spin coasts down over a few seconds.
  // It leans while it is dragged and comes back upright on a critically damped spring (no rocking:
  // stiffness w*w, damping 2*w), then is put exactly at rest so the base cannot creep by a cell.
  if (!d.on) s.yawV += (YAW_IDLE - s.yawV) * 0.3 * dt;
  s.yaw += s.yawV * dt;
  if (s.yaw > 6.2831853 || s.yaw < 0) s.yaw -= Math.floor(s.yaw / 6.2831853) * 6.2831853;
  s.tiltV += ((s.tiltGoal - s.tilt) * TILT_W * TILT_W - s.tiltV * 2 * TILT_W) * dt;
  s.tilt += s.tiltV * dt;
  if (s.tiltGoal === 0 && s.tilt > -0.003 && s.tilt < 0.003 && s.tiltV > -0.03 && s.tiltV < 0.03) { s.tilt = 0; s.tiltV = 0; }
  s.t += dt;
}

function palette(dt) {
  var s = S;
  if (s.pal < s.palTarget) s.pal = Math.min(s.palTarget, s.pal + dt / (s.palFast ? 1.2 : PAL_FADE));
  else { s.palFast = false; s.palHold -= dt; if (s.palHold <= 0) { s.palTarget++; s.palHold = PAL_HOLD; } }
  var n = PALETTES.length, i0 = Math.floor(s.pal) % n, i1 = (i0 + 1) % n, f = s.pal - Math.floor(s.pal);
  f = f * f * (3 - 2 * f);
  for (var k = 0; k < 5; k++) for (var c = 0; c < 3; c++) PC[k][c] = PALETTES[i0][k][c] + (PALETTES[i1][k][c] - PALETTES[i0][k][c]) * f;
}
function nextPalette() { S.palTarget = Math.floor(S.pal + 1e-6) + 1; S.palFast = true; S.palHold = PAL_HOLD; }

// ---- the wax field -----------------------------------------------------------------
function field(x, y, z) {
  var d = 9, i, k, dx, dy, dz, di, h;
  for (i = 0; i < cN; i++) {
    k = TL[cO + i]; dx = x - VX[k]; dy = y - VY[k]; dz = z - VZ[k];
    di = Math.sqrt(dx * dx + dy * dy + dz * dz) - VR[k];
    h = KS - (d > di ? d - di : di - d);
    if (h > 0) d = (d < di ? d : di) - h * h * KQ;
    else if (di < d) d = di;
  }
  return d;
}

function buildTiles() {
  var i, tx, ty, yaw = S.yaw, c = Math.cos(yaw), s = Math.sin(yaw);
  TN.fill(0);
  for (i = 0; i < MAXB; i++) {
    if (!bK[i]) { VR[i] = 0; continue; }
    VX[i] = bx[i] * c - bz[i] * s; VY[i] = by[i]; VZ[i] = bx[i] * s + bz[i] * c;
    VR[i] = br[i] * bg[i] * (1 + 0.1 * bFlash[i]);
    var reach = VR[i] + KS + 0.12;
    var x0 = Math.max(0, Math.floor((VX[i] - reach + HX) * 10)), x1 = Math.min(TW - 1, Math.floor((VX[i] + reach + HX) * 10));
    var y0 = Math.max(0, Math.floor((VY[i] - reach - 0.9) * 10)), y1 = Math.min(TH - 1, Math.floor((VY[i] + reach - 0.9) * 10));
    for (ty = y0; ty <= y1; ty++) for (tx = x0; tx <= x1; tx++) {
      var t = ty * TW + tx;
      if (TN[t] < TC) TL[t * TC + TN[t]++] = i;
    }
  }
}

// ---- input -------------------------------------------------------------------------
var V = { scale: 1, x0: 0, y0: 0, vc: 1.5, ct: 1, st: 0, ok: false };
function toLamp(px, py, out) {
  var U = (px - V.x0) / V.scale, Vy = (V.y0 - py) / V.scale + V.vc;
  out[0] = U * V.ct - Vy * V.st; out[1] = U * V.st + Vy * V.ct;
}
var _p = [0, 0];
function tap(px, py) {
  if (!V.ok) return;
  toLamp(px, py, _p);
  var u = _p[0], v = _p[1], i, best = -1, bd = 1e9;
  if (v < Y0 || v > Y1 || Math.abs(u) > glassR(v)) { nextPalette(); return; }
  var c = Math.cos(S.yaw), s = Math.sin(S.yaw);
  for (i = 2; i < MAXB; i++) {
    if (bK[i] !== 1) continue;
    var dx = bx[i] * c - bz[i] * s - u, dy = by[i] - v, d2 = dx * dx + dy * dy, r = br[i] + 0.05;
    if (d2 < r * r && d2 < bd) { bd = d2; best = i; }
  }
  if (best < 0 && countFree() < MAXB - 3) {
    // a fresh hot blob where the finger landed, in the middle of the glass's depth
    best = addBlob(u * c, v, -u * s, 0.105 + Math.random() * 0.05, 0.95, 0.2);
    if (best >= 0) bFlash[best] = 1;
    return;
  }
  if (best < 0) for (i = 2; i < MAXB; i++) {
    if (bK[i] !== 1) continue;
    var ex = bx[i] * c - bz[i] * s - u, ey = by[i] - v, e2 = ex * ex + ey * ey;
    if (e2 < bd) { bd = e2; best = i; }
  }
  if (best >= 0) { bT[best] = Math.min(1.25, bT[best] + 0.55); bM[best] = 1; bvy[best] += 0.22; bFlash[best] = 1; }
}
function onWheel(e) {
  if (state.currentMode !== MODE) return;
  e.preventDefault();
  userZoom = clamp(userZoom * Math.exp(-e.deltaY * 0.0012), 0.6, 2.8);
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
  userZoom = clamp(pinchZ0 * d / pinch0, 0.6, 2.8);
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

// ---- mode lifecycle ----------------------------------------------------------------
var WEIGHT = 0.1;
function fontK() { return state.isMobile ? 0.62 : 0.5; }
function initLavalamp3d() {
  state.GLYPH_WEIGHT = WEIGHT;
  var fk = fontK();
  if (state.FONT_SCALE !== fk) { state.FONT_SCALE = fk; resize(); }
  var W = state.COLS, H = state.ROWS, n = W * H;
  G = { w: W, h: H, cw: state.CHAR_W, ch: state.CHAR_H,
    c: new Uint8Array(n), r: new Float32Array(n), g: new Float32Array(n), b: new Float32Array(n), z: new Float32Array(n),
    hs: new Float32Array(n) };
  for (var i = 0; i < n; i++) G.hs[i] = hash(i % W, (i / W) | 0);
  if (!S) { S = newSim(); for (var k = 0; k < 900; k++) simStep(); }
  S.lastT = state.time;
  V.ok = false;
  listen(true);
  // test hook: frame cost and what the wax is doing; {warm: seconds} runs the lamp ahead
  window.__lavalamp3d = function (o) {
    if (o && o.warm && S) for (var q = 0; q < o.warm * 60; q++) simStep();
    if (o && o.zoom) { userZoom = o.zoom; zoomIdle = -1e6; }
    return S && { ms: +perf.ms.toFixed(2), chars: perf.chars, blobs: countFree(), list: Array.from(bK).map(function (k, q) { return k === 1 ? [+by[q].toFixed(2), +br[q].toFixed(2), +bT[q].toFixed(2)] : 0; }).filter(Boolean), heat: +S.heat.toFixed(2), tilt: +S.tilt.toFixed(4), yawV: +S.yawV.toFixed(2),
      yaw: +S.yaw.toFixed(2), pal: +S.pal.toFixed(2), zoom: userZoom, cols: G && G.w, rows: G && G.h };
  };
}
function cleanupLavalamp3d() {
  state.GLYPH_WEIGHT = 0;
  if (state.FONT_SCALE !== 1) { state.FONT_SCALE = 1; resize(); }
  listen(false);
  G = null; S = null; userZoom = 1; V.ok = false;
  try { delete window.__lavalamp3d; } catch (e) { window.__lavalamp3d = undefined; }
}

// lights (view space: x right, y up, z into the screen)
var KX = -0.50, KY = 0.58, KZ = -0.64;
(function () { var l = Math.hypot(KX, KY, KZ); KX /= l; KY /= l; KZ /= l; })();
var HXh = KX, HYh = KY, HZh = KZ - 1;
(function () { var l = Math.hypot(HXh, HYh, HZh); HXh /= l; HYh /= l; HZh /= l; })();
var C_PIPE = 124, C_SL = 47, C_BS = 92, C_EQ = 61, C_DASH = 45, C_US = 95, C_DOT = 46, C_COL = 58, C_TIL = 126,
  C_O = 111, C_LP = 40, C_RP = 41, C_SEMI = 59, C_COMMA = 44, C_APOS = 39;

function renderLavalamp3d() {
  clearCanvas();
  if (!G || !S || G.w !== state.COLS || G.h !== state.ROWS || G.cw !== state.CHAR_W) initLavalamp3d();
  var t0 = performance.now();
  var g = G, s = S, W = g.w, H = g.h, cw = g.cw, ch = g.ch, i;
  var active = state.currentMode === MODE;

  // clock
  var now = state.time;
  if (now < s.lastT) s.lastT = now;
  var dt = Math.min(now - s.lastT, 0.1); s.lastT = now;

  // view: the whole lamp fits the screen; zooming in closes on the glass
  var PW = W * cw, PH = H * ch;
  zoomIdle += dt;
  if (zoomIdle > 12) userZoom += (1 - userZoom) * Math.min(dt * 0.25, 1);
  var zk = smooth(1, 2.2, userZoom);
  var wide = PW > PH * 1.2;   // a wide screen stands close, on the glass; zooming out shows the whole lamp
  V.scale = Math.min(PH / (wide ? 2.36 : 3.8), PW / 1.62) * userZoom;
  V.vc = wide ? 1.9 - 0.3 * smooth(0.95, 0.64, userZoom) : 1.52 + 0.38 * zk; V.x0 = PW / 2; V.y0 = PH * 0.5;
  V.ct = Math.cos(s.tilt); V.st = Math.sin(s.tilt); V.ok = true;
  var scale = V.scale, ct = V.ct, st = V.st;

  // input
  var d = s.drag;
  if (pointer.clicked && active) {
    pointer.clicked = false;
    if (state.time > pinchUntil) tap(pointer.x, pointer.y - state.NAV_H);
    d.on = false; s.tiltGoal = 0;
  } else if (pointer.down && active && pinch0 <= 0 && state.time > pinchUntil) {
    toLamp(pointer.x, pointer.y - state.NAV_H, _p);
    if (!d.on) { d.on = true; d.vu = 0; d.vv = 0; d.pvx = 0; d.pvy = 0; d.px = pointer.x; d.py = pointer.y; d.u = _p[0]; d.v = _p[1]; }
    if (dt > 0) {
      var kf = 1 - Math.exp(-14 * dt);
      d.vu += (clamp((_p[0] - d.u) / dt, -3, 3) - d.vu) * kf;
      d.vv += (clamp((_p[1] - d.v) / dt, -3, 3) - d.vv) * kf;
      // the finger's own speed (lamp units a second), smoothed: touch moves do not land on every
      // frame, and a raw per-frame speed flaps the lean
      d.pvx += ((pointer.x - d.px) / dt / scale - d.pvx) * kf;
      d.pvy += ((pointer.y - d.py) / dt / scale - d.pvy) * kf;
      var ax = d.pvx < 0 ? -d.pvx : d.pvx, ay = d.pvy < 0 ? -d.pvy : d.pvy;
      // only a sideways drag leans and spins the lamp; an up-and-down swipe just stirs the wax
      var side = smooth(0.55, 0.8, ax / (ax + ay + 0.05)) * smooth(0.12, 0.4, ax);
      s.tiltGoal = clamp(-d.pvx * 0.13, -0.24, 0.24) * side;
      // the spin follows the finger (the glass is about half a unit across, so 3 rad per unit keeps
      // the wax under it and then some); let go and it coasts, see simStep
      if (side > 0) s.yawV += (clamp(d.pvx * 3.2, -YAW_MAX, YAW_MAX) - s.yawV) * side * (1 - Math.exp(-12 * dt));
      else s.yawV += (YAW_IDLE - s.yawV) * (1 - Math.exp(-3 * dt)) * smooth(0.3, 0.05, ax + ay);   // a still finger holds the lamp
    }
    d.u = _p[0]; d.v = _p[1]; d.px = pointer.x; d.py = pointer.y;
  } else { d.on = false; s.tiltGoal = 0; }

  s.acc += dt;
  var steps = 0;
  while (s.acc >= STEP && steps < 4) { simStep(); s.acc -= STEP; steps++; }
  if (s.acc > STEP) s.acc = 0;
  palette(dt);
  buildTiles();

  var hot = PC[0], cool = PC[1], liqT = PC[2], liqB = PC[3], glow = PC[4];
  var hr = hot[0], hg = hot[1], hb = hot[2], cr = cool[0], cg = cool[1], cb = cool[2];
  var gr = glow[0], gg = glow[1], gb = glow[2];
  var t = s.t, lampHeat = 0.75 + 0.25 * s.heat + 0.03 * Math.sin(t * 1.3);
  var bulbY = Y0 - 0.16;
  var gc = g.c, gR = g.r, gG = g.g, gB = g.b, gz = g.z, hs = g.hs;
  var cellU = cw / scale, e = 0.022;
  var x, y, idx = 0;

  for (y = 0; y < H; y++) {
    var Vy = (V.y0 - (y + 0.5) * ch) / scale + V.vc;
    for (x = 0; x < W; x++, idx++) {
      var U = ((x + 0.5) * cw - V.x0) / scale;
      var u = U * ct - Vy * st, v = U * st + Vy * ct;
      var hsh = hs[idx], code = 0, R = 0, Gc = 0, B = 0, lum;
      gz[idx] = -99;
      var au = u < 0 ? -u : u;
      var inLamp = false, pr = 0;
      if (v >= 0 && v < TOP && Vy > -0.02) {
        var pi = (v / TOP * NP) | 0;
        pr = PR[pi];
        inLamp = au < pr;
      }

      if (inLamp && v >= Y0 && v <= Y1) {
        // ---------------- glass ----------------
        var ri = pr - WALL, sN = u / pr, edge = au / pr;
        var slope = PD[pi];
        // highlights that sit on the glass, in front of everything inside it
        var k1 = (sN + 0.60) / 0.075, k2 = (sN - 0.74) / 0.06;
        var vfade = smooth(Y0, Y0 + 0.25, v) * smooth(Y1, Y1 - 0.2, v);
        var streak = (Math.exp(-k1 * k1) * 0.62 + Math.exp(-k2 * k2) * 0.2) * vfade * (0.75 + 0.25 * Math.sin(v * 9 + 1));
        if (au >= ri) {
          // the wall of the bottle, seen edge on
          lum = 0.5 + 0.3 * lampHeat * smooth(Y1, Y0, v) + (u < 0 ? 0.16 : 0);
          code = (slope * (u < 0 ? -1 : 1) > 0.28) ? C_SL : (slope * (u < 0 ? -1 : 1) < -0.28 ? C_BS : (u < 0 ? C_LP : C_RP));
          if (slope > -0.12 && slope < 0.12) code = C_PIPE;
          R = lum * (0.55 + 0.45 * gr); Gc = lum * (0.55 + 0.45 * gg); B = lum * (0.6 + 0.4 * gb);
        } else {
          var zi = Math.sqrt(ri * ri - u * u), hit = false, z = -zi, dmin = 9, dd = 9;
          var tx = ((u + HX) * 10) | 0, ty = ((v - 0.9) * 10) | 0;
          cN = 0;
          if (tx >= 0 && tx < TW && ty >= 0 && ty < TH) { var tt = ty * TW + tx; cN = TN[tt]; cO = tt * TC; }
          if (cN) {
            var zs = 9, k, kb;
            for (k = 0; k < cN; k++) { kb = TL[cO + k]; var zz = VZ[kb] - VR[kb] - KS; if (zz < zs) zs = zz; }
            if (zs > z) z = zs;
            for (k = 0; k < 16 && z < zi; k++) {
              dd = field(u, v, z);
              if (dd < dmin) dmin = dd;
              if (dd < 0.01) { hit = true; break; }
              z += dd;
            }
          }
          var lt = (v - Y0) / (Y1 - Y0), fres = edge * edge * edge;
          var bdx = u, bdy = v - bulbY;
          if (hit) {
            // ---------------- wax ----------------
            var nx = field(u + e, v, z) - dd, ny = field(u, v + e, z) - dd, nz = field(u, v, z + e) - dd;
            var nl = 1 / (Math.sqrt(nx * nx + ny * ny + nz * nz) + 1e-6); nx *= nl; ny *= nl; nz *= nl;
            if (z <= -zi + 1e-4) { nx *= 0.3; ny *= 0.3; nz = -1; }   // pressed flat against the glass
            // temperature: the blobs that own this point
            var wsum = 0, Tm = 0, fl = 0;
            for (k = 0; k < cN; k++) {
              kb = TL[cO + k];
              var qx = u - VX[kb], qy = v - VY[kb], qz = z - VZ[kb];
              var w = 1 - (Math.sqrt(qx * qx + qy * qy + qz * qz) - VR[kb]) / (KS * 1.6);
              if (w > 0) { w *= w; wsum += w; Tm += w * bT[kb]; fl += w * bFlash[kb]; }
            }
            if (wsum > 0) { Tm /= wsum; fl /= wsum; } else Tm = 0.5;
            var Tk = smooth(0.12, 0.95, Tm);
            // bulb below, key light above left, a rim where the wax turns away, liquid in front
            var bl = Math.sqrt(bdx * bdx + bdy * bdy + z * z) + 1e-5;
            var nb = -(nx * bdx + ny * bdy + nz * z) / bl; if (nb < 0) nb = 0;
            var nk = nx * KX + ny * KY + nz * KZ; if (nk < 0) nk = 0;
            var rim = 1 + nz; rim = rim < 0 ? 0 : rim * rim;
            var sp = nx * HXh + ny * HYh + nz * HZh; sp = sp > 0 ? Math.pow(sp, 22) : 0;
            var dep = (z + zi) / (2 * zi + 1e-5);
            lum = 0.44 + 0.2 * Tk + lampHeat * 0.85 * nb / (1 + 1.1 * bl * bl) + 0.36 * nk + 0.3 * rim * (0.5 + 0.5 * Tk);
            lum *= 1 - 0.36 * dep;
            lum += sp * 0.5 + fl * 0.3 + streak * 0.55 + fres * 0.25;
            if (lum > 1) lum = 1;
            code = LUT[(lum * 256) | 0];
            var cm = 0.7 + 0.6 * lum, wr = cr + (hr - cr) * Tk, wg = cg + (hg - cg) * Tk, wb = cb + (hb - cb) * Tk;
            var wh = sp * 0.6 + streak * 0.6 + fl * 0.25 + fres * 0.3 + (lum > 0.8 ? (lum - 0.8) * 1.2 : 0);
            // far wax takes on the liquid's colour
            var lq = dep * 0.45;
            R = (wr + (liqT[0] * 1.6 - wr) * lq) * cm + wh; Gc = (wg + (liqT[1] * 1.6 - wg) * lq) * cm + wh; B = (wb + (liqT[2] * 1.6 - wb) * lq) * cm + wh;
            gz[idx] = z;
          } else {
            // ---------------- liquid ----------------
            var hgl = lampHeat * 0.9 / (1 + 5.5 * (bdx * bdx * 0.7 + bdy * bdy));
            var halo = dmin < 9 ? Math.exp(-dmin * 9) * 0.34 : 0;
            lum = 0.10 + 0.05 * (1 - lt) + hgl * 0.42 + halo + fres * 0.34 + streak;
            lum += (hsh - 0.5) * 0.05;
            if (lum > 1) lum = 1;
            code = streak > 0.3 ? (hsh < 0.75 ? C_PIPE : C_COL) : LUT[((lum - halo * 0.8) * 0.24 * 256) | 0];
            var lr = liqB[0] + (liqT[0] - liqB[0]) * lt, lg = liqB[1] + (liqT[1] - liqB[1]) * lt, lb = liqB[2] + (liqT[2] - liqB[2]) * lt;
            var lm = 0.8 + 1.5 * lum, ga = hgl * 0.55 + halo * 1.5, lw = streak * 0.85 + fres * 0.32;
            R = lr * lm + gr * ga + lw; Gc = lg * lm + gg * ga + lw; B = lb * lm + gb * ga + lw;
            gz[idx] = 99;
          }
        }
      } else if (inLamp) {
        // ---------------- metal base and cap ----------------
        var ms = u / pr, mz = Math.sqrt(1 - ms * ms), md = PD[(v / TOP * NP) | 0], ml = 1 / Math.sqrt(1 + md * md);
        var mnx = ms * ml, mny = -md * ml, mnz = -mz * ml;
        var mk = mnx * KX + mny * KY + mnz * KZ; if (mk < 0) mk = 0;
        var b1 = (ms + 0.52) / 0.13, b2 = (ms - 0.34) / 0.07, b3 = (ms - 0.8) / 0.08;
        var band = Math.exp(-b1 * b1) * 0.6 + Math.exp(-b2 * b2) * 0.22 + Math.exp(-b3 * b3) * 0.12;
        // the cup under the glass and the cap above it catch the wax's light
        var up = v < Y0 ? smooth(0.5, Y0, v) : smooth(TOP, Y1, v) * 0.5;
        lum = 0.07 + 0.24 * mk + band * (0.5 + 0.4 * mny) + up * lampHeat * 0.26 * mz;
        lum += (hsh - 0.5) * 0.03;
        var rowU = cellU * ch / cw * 1.05;
        var seam = (v < Y0 && v > Y0 - rowU) || (v > Y1 && v < Y1 + rowU) || (v > 0.40 && v < 0.40 + rowU);
        if (seam) lum = lum * 0.7 + 0.42;
        lum = clamp(lum, 0.04, 1);
        code = seam ? C_EQ : (au > pr - cellU * 0.9 ? (md * (u < 0 ? -1 : 1) > 0.3 ? C_SL : md * (u < 0 ? -1 : 1) < -0.3 ? C_BS : C_PIPE) : METAL[clamp((lum * 1.5 * METAL.length) | 0, 0, METAL.length - 1)]);
        var mm = 0.3 + 1.0 * lum, tint = up * 0.55 * lampHeat;
        R = (0.66 + (gr - 0.66) * tint) * mm; Gc = (0.68 + (gg - 0.68) * tint) * mm; B = (0.76 + (gb - 0.76) * tint) * mm;
      } else if (Vy < 0) {
        // ---------------- table ----------------
        var tq = U * U / 1.9 + Vy * Vy / 0.085, tl = lampHeat * 0.62 / (1 + tq * 2.6);
        var sh = Math.exp(-(U * U / 0.3 + Vy * Vy / 0.006)) * 0.8;   // the base's own shadow
        lum = (0.03 + tl) * (1 - sh);
        // a soft mirror of the glowing glass
        var mv = -Vy * 3.2 + 0.55, mrr = 0.5 - 0.09 * (mv - Y0);
        if (mv > Y0 && mv < Y1 && (U < 0 ? -U : U) < mrr) lum += 0.13 * lampHeat * (1 - (mv - Y0) / (Y1 - Y0)) * (0.6 + 0.4 * Math.sin(U * 40 + t * 0.7 + Vy * 30));
        if (hsh > 0.28 + lum * 3.2) code = 0;
        else {
          code = lum > 0.42 ? C_EQ : lum > 0.24 ? (hsh < 0.5 * (0.28 + lum * 3.2) ? C_EQ : C_DASH) : lum > 0.11 ? (hsh < 0.3 ? C_TIL : C_DASH) : (hsh < 0.12 ? C_US : hsh < 0.2 ? C_DASH : C_DOT);
          var tm = 0.2 + 1.7 * lum;
          R = (0.25 + 0.75 * gr) * tm; Gc = (0.22 + 0.78 * gg) * tm; B = (0.3 + 0.7 * gb) * tm;
        }
        if (Vy > -cellU * ch / cw && code === 0) { code = C_US; R = 0.2 + 0.2 * gr; Gc = 0.2 + 0.2 * gg; B = 0.26 + 0.2 * gb; }
      } else {
        // ---------------- wall ----------------
        var wy = v < 1.15 ? v - 1.15 : v > 2.55 ? v - 2.55 : 0, wx = au - 0.42; if (wx < 0) wx = 0;
        var wd2 = wx * wx + wy * wy * 0.7;
        var wgl = lampHeat / (1 + wd2 * 2.3);
        lum = 0.02 + 0.34 * wgl * wgl + 0.1 * wgl;
        var dens = 0.06 + 0.5 * wgl + 0.9 * wgl * wgl;
        if (hsh < dens) {
          var h2 = hsh / dens;
          code = lum > 0.2 ? (h2 < 0.3 ? C_SEMI : h2 < 0.75 ? C_COL : C_DOT) : lum > 0.1 ? (h2 < 0.25 ? C_COL : h2 < 0.4 ? C_APOS : C_DOT) : (h2 < 0.8 ? C_DOT : C_COMMA);
          var wm = 0.22 + 2.0 * lum, wl = smooth(0.4, 3.2, v);
          R = (gr * 0.75 + liqT[0] * 0.8 * wl) * wm + 0.05; Gc = (gg * 0.75 + liqT[1] * 0.8 * wl) * wm + 0.05; B = (gb * 0.75 + liqT[2] * 0.8 * wl) * wm + 0.07;
        }
      }
      gc[idx] = code; gR[idx] = R; gG[idx] = Gc; gB[idx] = B;
    }
  }

  // bubbles in the liquid (hidden behind wax that is nearer than they are)
  var cyw = Math.cos(s.yaw), syw = Math.sin(s.yaw);
  for (i = 0; i < NBUB; i++) {
    var bu = ux[i] * cyw - uz[i] * syw, bzv = ux[i] * syw + uz[i] * cyw, bv = uy[i];
    var bU = bu * ct + bv * st, bV = -bu * st + bv * ct;
    var bc = Math.floor((V.x0 + bU * scale) / cw), brw = Math.floor((V.y0 - (bV - V.vc) * scale) / ch);
    if (bc < 0 || bc >= W || brw < 0 || brw >= H) continue;
    var bi = brw * W + bc;
    if (gz[bi] < bzv) continue;
    var near = 0.6 + 0.4 * (0.5 - bzv);
    gc[bi] = us[i] > 0.17 ? C_O : us[i] > 0.12 ? 42 : C_DOT;
    gR[bi] = (0.5 + 0.5 * gr) * near; gG[bi] = (0.5 + 0.5 * gg) * near; gB[bi] = (0.55 + 0.45 * gb) * near;
  }

  // paint
  var n = W * H, chars = 0;
  for (i = 0; i < n; i++) {
    var c = gc[i];
    if (!c) continue;
    chars++;
    var rr = gR[i], gq = gG[i], bq = gB[i];
    drawChar(CH[c], i % W, (i / W) | 0, rr >= 1 ? 255 : rr <= 0 ? 0 : (rr * 255) | 0, gq >= 1 ? 255 : gq <= 0 ? 0 : (gq * 255) | 0, bq >= 1 ? 255 : bq <= 0 ? 0 : (bq * 255) | 0, 1);
  }
  perf.chars = chars;
  var ms = performance.now() - t0;
  perf.ms += (ms - perf.ms) * (perf.ms ? 0.08 : 1);
}

registerMode(MODE, { init: initLavalamp3d, render: renderLavalamp3d, cleanup: cleanupLavalamp3d });
