import { clearCanvas, drawChar } from '../core/draw.js';
import { pointer } from '../core/pointer.js';
import { registerMode } from '../core/registry.js';
import { state } from '../core/state.js';
import { resize } from '../core/canvas.js';

// nightdrive: a night drive through an endless, seeded procedural world, all in coloured ASCII.
// The map is a jittered grid of junction nodes generated in 96 m chunks: country lanes wind
// between them, a highway runs along every ninth row, and where a low-frequency zone field runs
// high the grid fills in to city blocks. The same seed always gives the same world. Each chunk
// is rasterised once into a road-distance field that the per-cell ground pass reads.
// The car is drawn from ray-cast boxes; headlights are real spot lights that light the road,
// grass, trees and buildings ahead in amber. Street lamps pool sodium light, pylons carry
// sagging wires across the sky, traffic follows the same road graph with its own lights.
// Left alone, an autopilot picks its own route at every junction, overtakes and keeps
// exploring. Phone: hold the left or right half to steer (it cruises by itself), BRAKE and
// HORN buttons. Desktop: arrows / WASD, space to drift, H for horn + flash.

var MODE = 'nightdrive';
var TAU = Math.PI * 2;
var SEED = 1986;
var RAMP = '$QB%8&0#@oauenjzt[]{}<>rcvx+=1il!;:,';
var C_PIPE = 124, C_DASH = 45, C_SL = 47, C_BS = 92;

function codes(s) {
  var a = new Uint8Array(s.length);
  for (var i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) === 32 ? 0 : s.charCodeAt(i);
  return a;
}
var RAMP_C = codes(RAMP);
var LEAF_G = codes("%&8@*o#Q");
var GRASS_ALT = codes(",'`\"");
var CH = [];
for (var ci0 = 0; ci0 < 128; ci0++) CH[ci0] = String.fromCharCode(ci0);

// the ground's own ramp: symbols, no letters, so lit asphalt reads as texture, not text
var GRAMP_C = codes(".,:;-~=+*x#%&8@$");
var GLUT = new Uint8Array(1025);
for (var gi0 = 0; gi0 <= 1024; gi0++) GLUT[gi0] = GRAMP_C[Math.min(GRAMP_C.length - 1, (Math.pow(gi0 / 1024, 0.8) * GRAMP_C.length) | 0)];
var LUM_LUT = new Uint8Array(1025);
for (var li0 = 0; li0 <= 1024; li0++) {
  var lq = (Math.pow(1 - li0 / 1024, 1.15) * 35) | 0;
  LUM_LUT[li0] = RAMP_C[lq < 0 ? 0 : lq > 35 ? 35 : lq];
}
// tone curve: linear light 0..2 -> display byte, soft shoulder so hot spots stay coloured
var TONE = new Uint8Array(2049);
for (var ti0 = 0; ti0 <= 2048; ti0++) {
  var tc = ti0 / 1024;
  TONE[ti0] = Math.min(255, (255 * (1 - Math.exp(-1.7 * tc)) / (1 - Math.exp(-3.4))) | 0);
}

function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
function mix(a, b, f) { return a + (b - a) * f; }
function sstep(a, b, x) { x = (x - a) / (b - a); x = x < 0 ? 0 : x > 1 ? 1 : x; return x * x * (3 - 2 * x); }
function ih(a, b) {
  var h = (Math.imul(a | 0, 374761393) + Math.imul(b | 0, 668265263) + Math.imul(SEED, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
function ih3(a, b, c) { return ih(a + Math.imul(c | 0, 1013), b - Math.imul(c | 0, 7919)); }
function vnoise(x, y) {
  var xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
  var a = ih(xi, yi), b = ih(xi + 1, yi), c = ih(xi, yi + 1), d = ih(xi + 1, yi + 1);
  var u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
function rng(seed) {
  var s = seed >>> 0;
  return function () {
    s = (s + 0x6D2B79F5) >>> 0;
    var t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// =====================================================================================
// The world: a seeded node grid. Node (i,j) sits near the centre of chunk (i,j).
// =====================================================================================
var CHK = 96;
var HW_ROW = 9;
var CLS_COUNTRY = 1, CLS_HIGHWAY = 2, CLS_CITY = 3;
var HALFW = [0, 3.7, 7.4, 5.2];
var nodeCache = new Map(), edgeCache = new Map(), chunkCache = new Map();
var NOEDGE = { none: true };

function hwRow(j) { return ((j % HW_ROW) + HW_ROW) % HW_ROW === 0; }
function zoneVal(i, j) { return vnoise(i * 0.21 + 3.1, j * 0.21 - 7.4) * 0.75 + vnoise(i * 0.55 - 1.7, j * 0.55 + 4.2) * 0.25; }
function nkey(i, j) { return (i + 32768) * 65536 + (j + 32768); }
function getNode(i, j) {
  var k = nkey(i, j), n = nodeCache.get(k);
  if (n) return n;
  var z = zoneVal(i, j), city = z > 0.56, hw = hwRow(j);
  var jit = city ? 3 : hw ? 0 : 26;
  var jx = city ? 3 : hw ? 18 : 26;
  n = {
    i: i, j: j, zone: z, city: city, hw: hw,
    x: (i + 0.5) * CHK + (ih(i * 3 + 1, j * 5 + 2) - 0.5) * 2 * jx,
    z: (j + 0.5) * CHK + (ih(i * 7 + 3, j * 3 + 9) - 0.5) * 2 * jit,
    force: 0,
  };
  // every node forces two of its four links, so there are no dead ends
  var a = (ih(i * 11 + 5, j * 13 + 7) * 4) | 0, b = (a + 1 + ((ih(i * 17 + 1, j * 19 + 3) * 3) | 0)) % 4;
  n.force = (1 << a) | (1 << b);
  nodeCache.set(k, n);
  return n;
}
// dir 0: (i,j)->(i+1,j) east;  dir 1: (i,j)->(i,j+1) north.  force bits: 1 E, 2 N, 4 W, 8 S
function edgeExists(i, j, dir) {
  var a = getNode(i, j), b = dir === 0 ? getNode(i + 1, j) : getNode(i, j + 1);
  if (dir === 0 && a.hw) return true;
  if (a.city && b.city) return true;
  if (dir === 0 && ((a.force & 1) || (b.force & 4))) return true;
  if (dir === 1 && ((a.force & 2) || (b.force & 8))) return true;
  return ih(i * 23 + dir * 7 + 11, j * 29 + 5) < 0.2;
}
var NSEG = 14;
function getEdge(i, j, dir) {
  var k = nkey(i, j) * 2 + dir, e = edgeCache.get(k);
  if (e) return e === NOEDGE ? null : e;
  if (!edgeExists(i, j, dir)) { edgeCache.set(k, NOEDGE); return null; }
  var a = getNode(i, j), b = dir === 0 ? getNode(i + 1, j) : getNode(i, j + 1);
  var cls = dir === 0 && a.hw ? CLS_HIGHWAY : (a.city && b.city) ? CLS_CITY : CLS_COUNTRY;
  var bend = cls === CLS_CITY ? 0 : cls === CLS_HIGHWAY ? (ih(i * 5 + 2, j + 1) - 0.5) * 16 : (ih(i * 31 + dir, j * 37 + 2) - 0.5) * 70;
  var dx = b.x - a.x, dz = b.z - a.z, L = Math.hypot(dx, dz);
  var mx = (a.x + b.x) / 2 + (-dz / L) * bend, mz = (a.z + b.z) / 2 + (dx / L) * bend;
  e = {
    key: k, ia: i, ja: j, ib: dir === 0 ? i + 1 : i, jb: dir === 0 ? j : j + 1, dir: dir, cls: cls, hw: HALFW[cls],
    n: NSEG + 1, px: new Float64Array(NSEG + 1), pz: new Float64Array(NSEG + 1), cum: new Float64Array(NSEG + 1), len: 0,
    minx: 1e9, maxx: -1e9, minz: 1e9, maxz: -1e9, city: (a.zone + b.zone) / 2,
  };
  for (var s = 0; s <= NSEG; s++) {
    var t = s / NSEG, u = 1 - t;
    var x = u * u * a.x + 2 * u * t * mx + t * t * b.x, z = u * u * a.z + 2 * u * t * mz + t * t * b.z;
    e.px[s] = x; e.pz[s] = z;
    if (s > 0) e.cum[s] = e.cum[s - 1] + Math.hypot(x - e.px[s - 1], z - e.pz[s - 1]);
    if (x < e.minx) e.minx = x; if (x > e.maxx) e.maxx = x; if (z < e.minz) e.minz = z; if (z > e.maxz) e.maxz = z;
  }
  e.len = e.cum[NSEG];
  edgeCache.set(k, e);
  return e;
}
// the links at a node: fills NE_E (edge) and NE_D (+1 if the node is the edge's start)
var NE_E = [null, null, null, null], NE_D = new Int8Array(4), NE_N = 0;
function nodeEdges(i, j) {
  NE_N = 0;
  var e = getEdge(i, j, 0); if (e) { NE_E[NE_N] = e; NE_D[NE_N++] = 1; }
  e = getEdge(i, j, 1); if (e) { NE_E[NE_N] = e; NE_D[NE_N++] = 1; }
  e = getEdge(i - 1, j, 0); if (e) { NE_E[NE_N] = e; NE_D[NE_N++] = -1; }
  e = getEdge(i, j - 1, 1); if (e) { NE_E[NE_N] = e; NE_D[NE_N++] = -1; }
}
// a point on an edge at arc length s (from its start): _ex,_ez and unit tangent _etx,_etz
var _ex = 0, _ez = 0, _etx = 0, _etz = 1;
function edgeAt(e, s) {
  if (s <= 0) s = 0; else if (s >= e.len) s = e.len;
  var k = 1;
  while (k < NSEG && e.cum[k] < s) k++;
  var s0 = e.cum[k - 1], sl = e.cum[k] - s0 || 1e-6, f = (s - s0) / sl;
  var dx = e.px[k] - e.px[k - 1], dz = e.pz[k] - e.pz[k - 1];
  _ex = e.px[k - 1] + dx * f; _ez = e.pz[k - 1] + dz * f;
  var l = Math.hypot(dx, dz) || 1; _etx = dx / l; _etz = dz / l;
}
// nearest point on an edge: returns distance, sets _pa (arc)
var _pa = 0;
function edgeProject(e, x, z) {
  var best = 1e18, ba = 0;
  for (var k = 1; k <= NSEG; k++) {
    var ax = e.px[k - 1], az = e.pz[k - 1], dx = e.px[k] - ax, dz = e.pz[k] - az;
    var l2 = dx * dx + dz * dz || 1e-9, t = ((x - ax) * dx + (z - az) * dz) / l2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    var qx = ax + dx * t - x, qz = az + dz * t - z, d2 = qx * qx + qz * qz;
    if (d2 < best) { best = d2; ba = e.cum[k - 1] + t * (e.cum[k] - e.cum[k - 1]); }
  }
  _pa = ba;
  return Math.sqrt(best);
}

// ---- chunk rasters: distance to the nearest road centreline, its arc position and class ----
var RES = 0.5, NRS = CHK / RES;
var chunkBuilds = 0;
function getChunk(ci, cj) {
  var k = nkey(ci, cj), c = chunkCache.get(k);
  if (c) return c;
  if (chunkCache.size > 90) chunkCache.clear();
  var n = NRS * NRS;
  c = { ci: ci, cj: cj, dist: new Float32Array(n), along: new Float32Array(n), cls: new Uint8Array(n), junc: new Uint8Array(n),
    zone: zoneVal(ci, cj) };
  c.dist.fill(99);
  var x0 = ci * CHK, z0 = cj * CHK;
  for (var i = ci - 2; i <= ci + 1; i++) for (var j = cj - 2; j <= cj + 1; j++) for (var dir = 0; dir < 2; dir++) {
    var e = getEdge(i, j, dir);
    if (!e) continue;
    var R = e.hw + 18;
    if (e.maxx + R < x0 || e.minx - R > x0 + CHK || e.maxz + R < z0 || e.minz - R > z0 + CHK) continue;
    stampEdge(c, e, R, x0, z0);
  }
  chunkCache.set(k, c);
  chunkBuilds++;
  return c;
}
function stampEdge(c, e, R, x0, z0) {
  var jr = e.hw + 4;
  for (var k = 1; k <= NSEG; k++) {
    var ax = e.px[k - 1], az = e.pz[k - 1], dx = e.px[k] - ax, dz = e.pz[k] - az;
    var l2 = dx * dx + dz * dz || 1e-9, sl = e.cum[k] - e.cum[k - 1];
    var u0 = Math.max(0, Math.floor((Math.min(ax, ax + dx) - R - x0) / RES)), u1 = Math.min(NRS - 1, Math.ceil((Math.max(ax, ax + dx) + R - x0) / RES));
    var v0 = Math.max(0, Math.floor((Math.min(az, az + dz) - R - z0) / RES)), v1 = Math.min(NRS - 1, Math.ceil((Math.max(az, az + dz) + R - z0) / RES));
    for (var v = v0; v <= v1; v++) {
      var z = z0 + (v + 0.5) * RES, row = v * NRS;
      for (var u = u0; u <= u1; u++) {
        var x = x0 + (u + 0.5) * RES;
        var t = ((x - ax) * dx + (z - az) * dz) / l2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        var qx = ax + dx * t - x, qz = az + dz * t - z, d = Math.sqrt(qx * qx + qz * qz);
        var id = row + u;
        if (d < c.dist[id]) {
          var al = e.cum[k - 1] + t * sl;
          c.dist[id] = d; c.along[id] = al; c.cls[id] = e.cls;
          c.junc[id] = (al < jr || al > e.len - jr) ? 1 : 0;
        }
      }
    }
  }
}
var _lastChunk = null, _lcx = 1e9, _lcz = 1e9;
var _rd = 99, _ra = 0, _rc = 0, _rj = 0, _rz = 0;
function roadInfo(x, z) {
  var ci = Math.floor(x / CHK), cj = Math.floor(z / CHK), c = _lastChunk;
  if (ci !== _lcx || cj !== _lcz) { c = getChunk(ci, cj); _lastChunk = c; _lcx = ci; _lcz = cj; }
  var u = ((x - ci * CHK) / RES) | 0, v = ((z - cj * CHK) / RES) | 0;
  if (u >= NRS) u = NRS - 1; if (v >= NRS) v = NRS - 1;
  var id = v * NRS + u;
  _rd = c.dist[id]; _ra = c.along[id]; _rc = c.cls[id]; _rj = c.junc[id]; _rz = c.zone;
  return _rd;
}
function zoneAtXZ(x, z) { var fi = x / CHK - 0.5, fj = z / CHK - 0.5; return zoneVal(fi, fj); }

// =====================================================================================
// Camera (timber's projector, plus roll)
// =====================================================================================
var CX = 0, CY = 1, CZ = 6, FX = 0, FY = 0, FZ = -1, RX = 1, RY = 0, RZ = 0, UX = 0, UY = 1, UZ = 0;
var FPX = 600, OX = 0, OY = 0;
var _sx = 0, _sy = 0, _vz = 0, _sh = 0, _ok = false;
function project(x, y, z) {
  var dx = x - CX, dy = y - CY, dz = z - CZ;
  var vz = dx * FX + dy * FY + dz * FZ;
  if (vz < 0.4) { _ok = false; return; }
  _ok = true;
  var s = FPX / vz;
  _sx = OX + (dx * RX + dy * RY + dz * RZ) * s;
  _sy = OY - (dx * UX + dy * UY + dz * UZ) * s;
  _vz = vz; _sh = s;
}
function setCamera(tx, ty, tz, yaw, pitch, d, roll) {
  var cp = Math.cos(pitch);
  CX = tx + d * Math.sin(yaw) * cp; CY = ty + d * Math.sin(pitch); CZ = tz + d * Math.cos(yaw) * cp;
  FX = tx - CX; FY = ty - CY; FZ = tz - CZ;
  var l = Math.hypot(FX, FY, FZ); FX /= l; FY /= l; FZ /= l;
  RX = -FZ; RY = 0; RZ = FX;
  l = Math.hypot(RX, RZ) || 1; RX /= l; RZ /= l;
  UX = RY * FZ - RZ * FY; UY = RZ * FX - RX * FZ; UZ = RX * FY - RY * FX;
  var cr = Math.cos(roll), sr = Math.sin(roll);
  var rx = RX * cr + UX * sr, ry = RY * cr + UY * sr, rz = RZ * cr + UZ * sr;
  var ux = UX * cr - RX * sr, uy = UY * cr - RY * sr, uz = UZ * cr - RZ * sr;
  RX = rx; RY = ry; RZ = rz; UX = ux; UY = uy; UZ = uz;
}

// =====================================================================================
// Frame buffers
// =====================================================================================
var O_SKY = 1, O_GROUND = 2, O_GRASS = 3, O_TREE = 4, O_BUILD = 5, O_WIRE = 6, O_LAMP = 7, O_TRAFFIC = 8, O_CAR = 9, O_FX = 10, O_HUD = 11;
var G = null, S = null;
function buildTables() {
  var W = state.COLS, H = state.ROWS, n = W * H;
  var g = {
    w: W, h: H, cw: state.CHAR_W, ch: state.CHAR_H, mob: state.isMobile || n < 16000,
    chars: new Uint8Array(n), r: new Float32Array(n), gg: new Float32Array(n), b: new Float32Array(n),
    owner: new Uint8Array(n), zbuf: new Float32Array(n),
    colA: new Float32Array(W), rowB: new Float32Array(H),
  };
  g.PW = W * g.cw; g.PH = H * g.ch;
  g.TS = 8; g.tw = Math.ceil(W / g.TS); g.th = Math.ceil(H / g.TS);
  g.tileN = new Uint8Array(g.tw * g.th); g.tileL = new Uint8Array(g.tw * g.th * MAXL); g.tileAll = new Uint8Array(g.tw * g.th);
  // minimap
  g.mw = clamp(Math.round(W * 0.27), 17, 34);
  g.mh = Math.max(8, Math.round(g.mw * g.cw / g.ch));
  g.mcode = new Uint8Array(g.mw * g.mh); g.mcls = new Uint8Array(g.mw * g.mh);
  return g;
}

function lineGlyph(dx, dy) {
  dx /= G.cw; dy /= G.ch;
  var ax = Math.abs(dx), ay = Math.abs(dy);
  if (ay > 2.0 * ax) return C_PIPE;
  if (ax > 2.0 * ay) return C_DASH;
  return dx * dy < 0 ? C_SL : C_BS;
}
function plot(sx, sy, vz, code, r, gg, b, own) {
  var g = G, c = Math.floor(sx / g.cw), rr = Math.floor(sy / g.ch);
  if (c < 0 || c >= g.w || rr < 0 || rr >= g.h) return;
  var id = rr * g.w + c;
  if (vz < g.zbuf[id]) {
    if (g.owner[id] === O_CAR && own !== O_FX) return;
    g.chars[id] = code; g.r[id] = r; g.gg[id] = gg; g.b[id] = b; g.owner[id] = own; g.zbuf[id] = vz;
  }
}
function stroke3(x0, y0, z0, x1, y1, z1, r, gg, b, own) {
  project(x0, y0, z0); if (!_ok) return;
  var ax = _sx, ay = _sy, az = _vz;
  project(x1, y1, z1); if (!_ok) return;
  var bx = _sx, by = _sy, bz = _vz;
  var g = G, n = Math.floor(Math.max(Math.abs(bx - ax) / g.cw, Math.abs(by - ay) / g.ch) * 1.3) + 2;
  if (n > 500) return;
  var code = lineGlyph(bx - ax, by - ay);
  for (var i = 0; i < n; i++) {
    var f = i / (n - 1);
    plot(ax + (bx - ax) * f, ay + (by - ay) * f, az + (bz - az) * f, code, r, gg, b, own);
  }
}

// =====================================================================================
// Lights
// =====================================================================================
var MAXL = 48;
var Lx = new Float64Array(MAXL), Ly = new Float64Array(MAXL), Lz = new Float64Array(MAXL);
var Ldx = new Float64Array(MAXL), Ldz = new Float64Array(MAXL), Lc0 = new Float64Array(MAXL), Lc1 = new Float64Array(MAXL);
var Lr2 = new Float64Array(MAXL), Lk = new Float64Array(MAXL), LI = new Float64Array(MAXL);
var LR = new Float64Array(MAXL), LG = new Float64Array(MAXL), LB = new Float64Array(MAXL), Lspot = new Uint8Array(MAXL);
var nL = 0;
function addLight(x, y, z, dx, dz, c0, c1, range, k, I, r, g, b) {
  if (nL >= MAXL) return;
  var i = nL++;
  Lx[i] = x; Ly[i] = y; Lz[i] = z; Ldx[i] = dx; Ldz[i] = dz; Lc0[i] = c0; Lc1[i] = c1;
  Lr2[i] = range * range; Lk[i] = k; LI[i] = I; LR[i] = r; LG[i] = g; LB[i] = b; Lspot[i] = c0 > -1 ? 1 : 0;
}
var MOONX = -0.35, MOONY = 0.8, MOONZ = 0.45;
(function () { var l = Math.hypot(MOONX, MOONY, MOONZ); MOONX /= l; MOONY /= l; MOONZ /= l; })();
var AMB_R = 0.03, AMB_G = 0.04, AMB_B = 0.08, MOON_R = 0.07, MOON_G = 0.10, MOON_B = 0.26;
var _lr = 0, _lg = 0, _lb = 0;
var AMB3 = AMB_R + AMB_G + AMB_B + (MOON_R + MOON_G + MOON_B) * MOONY;
function lightAt(x, y, z, nx, ny, nz) {
  var m = nx * MOONX + ny * MOONY + nz * MOONZ; if (m < 0) m = 0;
  var r = AMB_R + MOON_R * m, gq = AMB_G + MOON_G * m, b = AMB_B + MOON_B * m;
  for (var i = 0; i < nL; i++) {
    var dx = x - Lx[i], dy = y - Ly[i], dz = z - Lz[i], d2 = dx * dx + dy * dy + dz * dz;
    if (d2 > Lr2[i]) continue;
    var d = Math.sqrt(d2) + 1e-6, cone = 1, ndl = -(dx * nx + dy * ny + dz * nz) / d;
    if (Lspot[i]) {
      var hd = Math.sqrt(dx * dx + dz * dz) + 1e-6, ca = (dx * Ldx[i] + dz * Ldz[i]) / hd;
      if (ca < Lc0[i]) continue;
      cone = ca >= Lc1[i] ? 1 : (ca - Lc0[i]) / (Lc1[i] - Lc0[i]); cone *= cone;
      ndl = 0.35 + 0.65 * (ndl > 0 ? ndl : 0);
    } else {
      if (ndl <= -0.2) continue;
      ndl = 0.2 + 0.8 * (ndl > 0 ? ndl : 0);
    }
    var f = LI[i] / (1 + d2 * Lk[i]) * (1 - d2 / Lr2[i]) * cone * ndl;
    r += LR[i] * f; gq += LG[i] * f; b += LB[i] * f;
  }
  _lr = r; _lg = gq; _lb = b;
}

// =====================================================================================
// Primitive lists: boxes and spheres, ray-cast per cell
// =====================================================================================
var MAXB = 420;
var bX = new Float64Array(MAXB), bY = new Float64Array(MAXB), bZ = new Float64Array(MAXB), bC = new Float64Array(MAXB), bS = new Float64Array(MAXB);
var bHX = new Float64Array(MAXB), bHY = new Float64Array(MAXB), bHZ = new Float64Array(MAXB);
var bR = new Float32Array(MAXB), bG = new Float32Array(MAXB), bB = new Float32Array(MAXB), bM = new Uint8Array(MAXB), bO = new Uint8Array(MAXB), bSd = new Float64Array(MAXB);
var nB = 0;
var M_BODY = 1, M_CABIN = 2, M_TYRE = 3, M_HEAD = 4, M_TAIL = 5, M_TRAILER = 6, M_BUILD = 7, M_BILL = 8, M_STRIPE = 9;
function addBox(x, y, z, cs, sn, hx, hy, hz, mat, own, r, g, b, seed) {
  if (nB >= MAXB) return;
  var i = nB++;
  bX[i] = x; bY[i] = y; bZ[i] = z; bC[i] = cs; bS[i] = sn; bHX[i] = hx; bHY[i] = hy; bHZ[i] = hz;
  bM[i] = mat; bO[i] = own; bR[i] = r; bG[i] = g; bB[i] = b; bSd[i] = seed;
}
// a box in an object's frame: local (lx, ly, lz) about (x, z), heading (cs = cos h, sn = sin h)
// forward = (sn, cs), right = (-cs, sn)
function addLocalBox(x, z, cs, sn, lx, ly, lz, hx, hy, hz, mat, own, r, g, b, seed) {
  addBox(x - cs * lx + sn * lz, ly, z + sn * lx + cs * lz, cs, sn, hx, hy, hz, mat, own, r, g, b, seed);
}
var MAXS = 700;
var sX = new Float64Array(MAXS), sY = new Float64Array(MAXS), sZ = new Float64Array(MAXS), sRad = new Float64Array(MAXS);
var sR = new Float32Array(MAXS), sG = new Float32Array(MAXS), sB = new Float32Array(MAXS), sSd = new Float64Array(MAXS);
var nS = 0;
function addSphere(x, y, z, rad, r, g, b, seed) {
  if (nS >= MAXS) return;
  var i = nS++;
  sX[i] = x; sY[i] = y; sZ[i] = z; sRad[i] = rad; sR[i] = r; sG[i] = g; sB[i] = b; sSd[i] = seed;
}

var BILL_TXT = ['MOTEL', 'OPEN 24H', 'TACOS', 'RADIO 99', 'VACANCY', 'NEON', 'DRIVE IN'];
var flashK = 0, brakeOn = 0;

function shadeBoxHit(i, face, sign, lx, ly, lz, wx, wy, wz, nx, ny, nz, id, t) {
  var g = G, mat = bM[i], code = 35, r, gq, b;
  var fog = clamp(1.3 - t / 120, 0.15, 1);
  if (mat === M_HEAD) {
    var hb = 0.95 + 0.6 * flashK * (bO[i] === O_CAR ? 1 : 0);
    g.chars[id] = 64; g.r[id] = 1.1 * hb; g.gg[id] = 0.95 * hb; g.b[id] = 0.55 * hb; return;
  }
  if (mat === M_TAIL) {
    var tb = bO[i] === O_CAR && brakeOn ? 1.6 : 0.95;
    g.chars[id] = 35; g.r[id] = 1.0 * tb; g.gg[id] = 0.08 * tb; g.b[id] = 0.06 * tb; return;
  }
  lightAt(wx, wy, wz, nx, ny, nz);
  var ar = bR[i], ag = bG[i], ab = bB[i];
  // view-facing rim and a cold moon specular so the bodywork reads against the dark
  var vd = -(nx * FX + ny * FY + nz * FZ); if (vd < 0) vd = 0;
  var rim = (1 - vd) * (1 - vd);
  var hx2 = MOONX - FX, hy2 = MOONY - FY, hz2 = MOONZ - FZ, hl = Math.hypot(hx2, hy2, hz2);
  var spec = Math.pow(Math.max(0, (nx * hx2 + ny * hy2 + nz * hz2) / hl), 24);
  if (mat === M_BODY || mat === M_STRIPE) {
    var self = bO[i] === O_CAR ? 0.5 : 0.16;
    if (mat === M_STRIPE && Math.abs(lx) < bHX[i] * 0.22) { ar = 0.95; ag = 0.95; ab = 0.95; }
    r = ar * (_lr + self) + 0.5 * spec + 0.35 * rim * ar;
    gq = ag * (_lg + self) + 0.55 * spec + 0.35 * rim * ag;
    b = ab * (_lb + self) + 0.7 * spec + 0.35 * rim * ab;
  } else if (mat === M_CABIN) {
    if (face === 1 && sign > 0) { // roof in body colour
      r = ar * (_lr + 0.2) + 0.6 * spec; gq = ag * (_lg + 0.2) + 0.6 * spec; b = ab * (_lb + 0.2) + 0.8 * spec;
    } else {
      var streak = ((ly * 7 + lz * 3 + lx * 2) % 1.6 + 1.6) % 1.6 < 0.35 ? 1 : 0;
      r = 0.06 + 0.25 * _lr + 0.25 * streak + 0.5 * spec; gq = 0.10 + 0.25 * _lg + 0.32 * streak + 0.5 * spec; b = 0.20 + 0.3 * _lb + 0.45 * streak + 0.6 * spec;
      g.chars[id] = streak ? 47 : (((lx * 4) | 0) & 1 ? 58 : 59); g.r[id] = r * fog; g.gg[id] = gq * fog; g.b[id] = b * fog; return;
    }
  } else if (mat === M_TYRE) {
    var rad = face === 0 ? Math.hypot(ly, lz) : 1;
    if (face === 0 && rad < 0.17) { r = 0.35 + 0.4 * _lr; gq = 0.35 + 0.4 * _lg; b = 0.38 + 0.45 * _lb; code = 111; }
    else { r = 0.04 + 0.15 * _lr; gq = 0.04 + 0.15 * _lg; b = 0.05 + 0.15 * _lb; code = face === 0 ? 64 : 35; }
    g.chars[id] = code; g.r[id] = r; g.gg[id] = gq; g.b[id] = b; return;
  } else if (mat === M_TRAILER) {
    var rib = ((lz % 1.1) + 1.1) % 1.1 < 0.22;
    r = ar * (_lr + 0.12) + 0.3 * spec; gq = ag * (_lg + 0.12) + 0.3 * spec; b = ab * (_lb + 0.12) + 0.4 * spec;
    if (face !== 1) { code = rib ? 124 : 61; if (rib) { r *= 0.6; gq *= 0.6; b *= 0.6; } }
    g.chars[id] = code; g.r[id] = r * fog; g.gg[id] = gq * fog; g.b[id] = b * fog; return;
  } else if (mat === M_BUILD) {
    if (face === 1) {
      r = 0.10 * _lr + 0.02; gq = 0.10 * _lg + 0.02; b = 0.12 * _lb + 0.03;
      code = ((lx * 1.3 | 0) + (lz * 1.3 | 0)) & 1 ? 46 : 58;
      if (Math.abs(Math.abs(lx) - bHX[i]) < 0.6 || Math.abs(Math.abs(lz) - bHZ[i]) < 0.6) { r *= 3; gq *= 3; b *= 3; code = 61; }
    } else {
      var u = face === 0 ? lz : lx, v = ly + bHY[i];
      var fl = Math.floor(v / 3.2), fv = v / 3.2 - fl, cl = Math.floor(u / 2.6), fu = u / 2.6 - cl;
      var win = fv > 0.34 && fv < 0.82 && fu > 0.22 && fu < 0.8 && v > 2.2;
      if (win) {
        var hh = ih3(cl + (bSd[i] * 997 | 0), fl, face * 2 + (sign > 0 ? 1 : 0));
        if (hh > 0.5) {
          var warm = hh > 0.8;
          var fk = hh > 0.985 ? 0.6 + 0.4 * Math.sin(state.time * 9 + hh * 50) : 1;
          r = (warm ? 0.95 : 0.55) * fk; gq = (warm ? 0.72 : 0.78) * fk; b = (warm ? 0.32 : 0.95) * fk;
          g.chars[id] = fv > 0.6 ? 35 : 72; g.r[id] = r * fog; g.gg[id] = gq * fog; g.b[id] = b * fog; return;
        }
        r = 0.02 + 0.05 * _lr; gq = 0.03 + 0.05 * _lg; b = 0.06 + 0.08 * _lb; code = 46;
      } else {
        r = ar * (_lr + 0.16); gq = ag * (_lg + 0.16); b = ab * (_lb + 0.2);
        code = 0;
        // corners and floor lines pick out the volume
        var eu = face === 0 ? bHZ[i] - Math.abs(lz) : bHX[i] - Math.abs(lx);
        if (eu < 0.35) { code = 124; r += 0.08; gq += 0.08; b += 0.14; }
        else if (fv < 0.12) { code = 95; r *= 1.3; gq *= 1.3; b *= 1.4; }
      }
    }
  } else if (mat === M_BILL) {
    if (face === 2 && sign < 0) {
      var txt = BILL_TXT[(bSd[i] * BILL_TXT.length) | 0];
      var uu = (lx / bHX[i] + 1) / 2, vv = (ly / bHY[i] + 1) / 2;
      var neon = bSd[i] * 6.28;
      var nr = 0.6 + 0.4 * Math.sin(neon), ngc = 0.35 + 0.35 * Math.sin(neon + 2.1), nb = 0.6 + 0.4 * Math.sin(neon + 4.2);
      var edge = uu < 0.04 || uu > 0.96 || vv < 0.1 || vv > 0.9;
      if (edge) { g.chars[id] = 61; g.r[id] = nr; g.gg[id] = ngc; g.b[id] = nb; return; }
      var tl = txt.length, ti = Math.floor((uu - 0.08) / 0.84 * tl);
      if (vv > 0.33 && vv < 0.7 && ti >= 0 && ti < tl && txt.charCodeAt(ti) !== 32) {
        g.chars[id] = txt.charCodeAt(ti); g.r[id] = 1.1; g.gg[id] = 0.95; g.b[id] = 0.75; return;
      }
      g.chars[id] = (lx * 3 | 0) & 1 ? 45 : 126; g.r[id] = nr * 0.35; g.gg[id] = ngc * 0.35; g.b[id] = nb * 0.35; return;
    }
    r = 0.08 + 0.2 * _lr; gq = 0.08 + 0.2 * _lg; b = 0.1 + 0.2 * _lb; code = 35;
  } else { r = ar * _lr; gq = ag * _lg; b = ab * _lb; }
  var lum = (0.3 * r + 0.55 * gq + 0.15 * b) * 1.6;
  lum = lum > 1 ? 1 : lum;
  if (code === 0 || mat === M_BODY || mat === M_STRIPE || mat === M_CABIN) code = LUM_LUT[(lum * 1024) | 0] || 46;
  g.chars[id] = code; g.r[id] = r * fog; g.gg[id] = gq * fog; g.b[id] = b * fog;
}

function rasterBoxes(only) {
  var g = G, W = g.w, H = g.h, cw = g.cw, ch = g.ch;
  for (var i = 0; i < nB; i++) {
    var own = bO[i];
    if (only ? own !== O_CAR : own === O_CAR) continue;
    var cs = bC[i], sn = bS[i], hx = bHX[i], hy = bHY[i], hz = bHZ[i];
    var rtx = -cs, rtz = sn, fx = sn, fz = cs;
    // screen bbox from the 8 corners
    var mnx = 1e9, mxx = -1e9, mny = 1e9, mxy = -1e9, bad = false;
    for (var k = 0; k < 8; k++) {
      var ax = (k & 1 ? hx : -hx), ay = (k & 2 ? hy : -hy), az = (k & 4 ? hz : -hz);
      project(bX[i] + rtx * ax + fx * az, bY[i] + ay, bZ[i] + rtz * ax + fz * az);
      if (!_ok) { bad = true; break; }
      if (_sx < mnx) mnx = _sx; if (_sx > mxx) mxx = _sx; if (_sy < mny) mny = _sy; if (_sy > mxy) mxy = _sy;
    }
    if (bad) continue;
    var c0 = Math.max(0, Math.floor(mnx / cw)), c1 = Math.min(W - 1, Math.floor(mxx / cw));
    var r0 = Math.max(0, Math.floor(mny / ch)), r1 = Math.min(H - 1, Math.floor(mxy / ch));
    if (c1 < c0 || r1 < r0) continue;
    var ox = CX - bX[i], oy = CY - bY[i], oz = CZ - bZ[i];
    var olx = ox * rtx + oz * rtz, oly = oy, olz = ox * fx + oz * fz;
    for (var r = r0; r <= r1; r++) {
      var bb = g.rowB[r];
      for (var c = c0; c <= c1; c++) {
        var aa = g.colA[c];
        var dx = FX + RX * aa + UX * bb, dy = FY + RY * aa + UY * bb, dz = FZ + RZ * aa + UZ * bb;
        var dlx = dx * rtx + dz * rtz, dly = dy, dlz = dx * fx + dz * fz;
        var tmin = -1e9, tmax = 1e9, face = 0, sgn = 1, t1, t2, s;
        if (Math.abs(dlx) < 1e-9) { if (olx < -hx || olx > hx) continue; }
        else { t1 = (-hx - olx) / dlx; t2 = (hx - olx) / dlx; s = -1; if (t1 > t2) { var q = t1; t1 = t2; t2 = q; s = 1; } if (t1 > tmin) { tmin = t1; face = 0; sgn = s; } if (t2 < tmax) tmax = t2; }
        if (Math.abs(dly) < 1e-9) { if (oly < -hy || oly > hy) continue; }
        else { t1 = (-hy - oly) / dly; t2 = (hy - oly) / dly; s = -1; if (t1 > t2) { q = t1; t1 = t2; t2 = q; s = 1; } if (t1 > tmin) { tmin = t1; face = 1; sgn = s; } if (t2 < tmax) tmax = t2; }
        if (tmax < tmin) continue;
        if (Math.abs(dlz) < 1e-9) { if (olz < -hz || olz > hz) continue; }
        else { t1 = (-hz - olz) / dlz; t2 = (hz - olz) / dlz; s = -1; if (t1 > t2) { q = t1; t1 = t2; t2 = q; s = 1; } if (t1 > tmin) { tmin = t1; face = 2; sgn = s; } if (t2 < tmax) tmax = t2; }
        if (tmax < tmin || tmin < 0.3) continue;
        var id = r * W + c;
        if (!(tmin < g.zbuf[id])) continue;
        if (g.owner[id] === O_CAR && own !== O_CAR) continue;
        // the face normal is opposite the ray on the entering slab: sgn is that face's sign
        sgn = -sgn;
        var nlx = face === 0 ? sgn : 0, nly = face === 1 ? sgn : 0, nlz = face === 2 ? sgn : 0;
        var nx = rtx * nlx + fx * nlz, nz = rtz * nlx + fz * nlz;
        var lx = olx + dlx * tmin, ly = oly + dly * tmin, lz = olz + dlz * tmin;
        shadeBoxHit(i, face, sgn, lx, ly, lz, CX + dx * tmin, CY + dy * tmin, CZ + dz * tmin, nx, nly, nz, id, tmin);
        g.owner[id] = own; g.zbuf[id] = tmin;
      }
    }
  }
}

function rasterSpheres() {
  var g = G, W = g.w, H = g.h, cw = g.cw, ch = g.ch, t = S.t;
  for (var i = 0; i < nS; i++) {
    project(sX[i], sY[i], sZ[i]); if (!_ok || _vz < 2) continue;
    var rp = sRad[i] * _sh * 1.05;
    var c0 = Math.max(0, Math.floor((_sx - rp) / cw)), c1 = Math.min(W - 1, Math.floor((_sx + rp) / cw));
    var r0 = Math.max(0, Math.floor((_sy - rp) / ch)), r1 = Math.min(H - 1, Math.floor((_sy + rp) / ch));
    if (c1 < c0 || r1 < r0) continue;
    var ox = CX - sX[i], oy = CY - sY[i], oz = CZ - sZ[i], rad = sRad[i], cc = ox * ox + oy * oy + oz * oz - rad * rad;
    var seed = sSd[i], sway = 0.08 * Math.sin(t * 1.3 + seed * 20);
    var fogv = clamp(1.3 - _vz / 120, 0.15, 1);
    for (var r = r0; r <= r1; r++) {
      var bb = g.rowB[r];
      for (var c = c0; c <= c1; c++) {
        var aa = g.colA[c];
        var dx = FX + RX * aa + UX * bb, dy = FY + RY * aa + UY * bb, dz = FZ + RZ * aa + UZ * bb;
        var A = dx * dx + dy * dy + dz * dz, B = ox * dx + oy * dy + oz * dz, disc = B * B - A * cc;
        if (disc < 0) continue;
        var tt = (-B - Math.sqrt(disc)) / A;
        if (tt < 0.5) continue;
        var id = r * W + c;
        if (!(tt < g.zbuf[id]) || g.owner[id] === O_CAR) continue;
        var px = CX + dx * tt, py = CY + dy * tt, pz = CZ + dz * tt;
        var nx = (px - sX[i]) / rad, ny = (py - sY[i]) / rad, nz = (pz - sZ[i]) / rad;
        var ndv = -(nx * dx + ny * dy + nz * dz) / Math.sqrt(A);
        var hq = ih3(Math.floor(px * 2.4 + sway * 6), Math.floor(py * 2.4), Math.floor(pz * 2.4));
        if (ndv < 0.5 && hq < 0.55 - ndv * 0.6) continue;   // ragged leafy rim
        lightAt(px, py, pz, nx, ny, nz);
        var dap = 0.6 + 0.6 * hq;
        var mo = ny > 0 ? ny : 0;
        var rr = sR[i] * (_lr + 0.04 + 0.1 * mo) * dap, gq = sG[i] * (_lg + 0.06 + 0.16 * mo) * dap, b2 = sB[i] * (_lb + 0.12 + 0.34 * mo) * dap;
        var lum = (0.3 * rr + 0.55 * gq + 0.15 * b2) * 2.2;
        var code = lum < 0.06 && hq < 0.3 ? 58 : LEAF_G[(hq * LEAF_G.length) | 0];
        g.chars[id] = code; g.r[id] = rr * fogv; g.gg[id] = gq * fogv; g.b[id] = b2 * fogv; g.owner[id] = O_TREE; g.zbuf[id] = tt;
      }
    }
  }
}

// =====================================================================================
// Simulation: the player's car, traffic, particles
// =====================================================================================
var NAI = 11, NP = 360;
var K_DUST = 1, K_SPARK = 2;
var AI_COLS = [[0.85, 0.1, 0.1], [0.1, 0.75, 0.7], [0.92, 0.92, 0.88], [0.95, 0.75, 0.1], [0.3, 0.35, 0.95], [0.8, 0.3, 0.9], [0.25, 0.8, 0.3]];

function newSim() {
  var s = {
    t: 0, acc: 0, lastT: state.time,
    x: 0, z: 0, h: 0, vx: 0, vz: 0, steer: 0, yawRate: 0, slip: 0, onRoad: 1,
    cash: 14, dist: 0, nearMiss: 0, best: 0,
    lastInput: -99, autoK: 1, flash: 0, horn: 0, shake: 0, popT: 0, popTxt: '', hitCool: 0,
    camH: 0, camX: 0, camZ: 0, camRoll: 0, primed: false, camLook: 0,
    // the route: the edge being driven, its direction, the next one, lane
    rE: null, rD: 1, nE: null, nD: 1, laneT: 1.8, lane: 1.8, overtake: 0, prefH: 0, visited: new Float64Array(16), vN: 0,
    rnd: rng(SEED * 7 + 3),
    aE: new Array(NAI), aD: new Int8Array(NAI), aS: new Float64Array(NAI), aV: new Float64Array(NAI), aVt: new Float64Array(NAI),
    aLane: new Float64Array(NAI), aType: new Uint8Array(NAI), aCol: new Uint8Array(NAI), aOn: new Uint8Array(NAI),
    aX: new Float64Array(NAI), aZ: new Float64Array(NAI), aH: new Float64Array(NAI), aNear: new Uint8Array(NAI), aCool: new Float64Array(NAI),
    pX: new Float64Array(NP), pY: new Float64Array(NP), pZ: new Float64Array(NP), pVX: new Float32Array(NP), pVY: new Float32Array(NP), pVZ: new Float32Array(NP),
    pAge: new Float32Array(NP), pLife: new Float32Array(NP), pK: new Uint8Array(NP), pNext: 0,
    sparkT: 3, sparkX: 0, sparkY: 0, sparkZ: 0, sparkL: 0,
  };
  for (var i = 0; i < NAI; i++) s.aE[i] = null;
  placeCarAt(s, 0, 0);
  return s;
}
// put the car on a country edge near node (i0, j0)
function placeCarAt(s, i0, j0, wantCls) {
  var best = null, bestD = 1, bestScore = -1e9;
  for (var r = 0; r < 40 && !best; r++) {
    for (var di = -r; di <= r; di++) for (var dj = -r; dj <= r; dj++) {
      if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
      for (var dir = 0; dir < 2; dir++) {
        var e = getEdge(i0 + di, j0 + dj, dir);
        if (!e) continue;
        if (wantCls && e.cls !== wantCls) continue;
        var sc = e.len - r * 10;
        if (sc > bestScore) { bestScore = sc; best = e; bestD = 1; }
      }
    }
  }
  if (!best) return;
  s.rE = best; s.rD = bestD; s.nE = null;
  edgeAt(best, best.len * 0.25);
  var rtx = -_etz, rtz = _etx;
  s.x = _ex + rtx * 1.8; s.z = _ez + rtz * 1.8;
  s.h = Math.atan2(_etx, _etz); s.vx = _etx * 14; s.vz = _etz * 14;
  s.camH = s.h; s.primed = false; s.prefH = s.h; s.laneT = s.lane = laneFor(best);
  for (var i = 0; i < NAI; i++) s.aOn[i] = 0;
}
function laneFor(e) { return e.cls === CLS_HIGHWAY ? 5.4 : 1.8; }

function spawnP(kind, x, y, z, vx, vy, vz, life) {
  var s = S, i = s.pNext; s.pNext = (i + 1) % NP;
  s.pK[i] = kind; s.pX[i] = x; s.pY[i] = y; s.pZ[i] = z; s.pVX[i] = vx; s.pVY[i] = vy; s.pVZ[i] = vz; s.pAge[i] = 0; s.pLife[i] = life;
}
function gauss() { return Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(TAU * Math.random()); }

// ---- route choice at a junction: explore, avoid going back or re-treading recent edges ----
function chooseNext(s, e, d) {
  var ni = d > 0 ? e.ib : e.ia, nj = d > 0 ? e.jb : e.ja;
  nodeEdges(ni, nj);
  var n = getNode(ni, nj), bestE = null, bestD = 1, bestSc = -1e9;
  // the exploring heading drifts; the idle drive wanders off instead of circling
  s.prefH += (s.rnd() - 0.5) * 1.4;
  for (var k = 0; k < NE_N; k++) {
    var ce = NE_E[k], cd = NE_D[k];
    if (ce === e) continue;
    var ox = (cd > 0 ? ce.px[NSEG] : ce.px[0]) - n.x, oz = (cd > 0 ? ce.pz[NSEG] : ce.pz[0]) - n.z, ol = Math.hypot(ox, oz) || 1;
    var sc = (ox / ol) * Math.sin(s.prefH) + (oz / ol) * Math.cos(s.prefH);
    sc += s.rnd() * 0.9;
    for (var v = 0; v < 16; v++) if (s.visited[v] === ce.key) sc -= 1.2;
    if (ce.cls === CLS_HIGHWAY) sc += 0.25;
    if (sc > bestSc) { bestSc = sc; bestE = ce; bestD = cd; }
  }
  if (!bestE) { bestE = e; bestD = -d; }
  return bestE;
}
function chooseDir(s, e, d, next) {
  var ni = d > 0 ? e.ib : e.ia, nj = d > 0 ? e.jb : e.ja;
  return (next.ia === ni && next.ja === nj) ? 1 : -1;
}
// a point on the route, arc `a` from the current edge's travel start
function routeAt(s, a) {
  var e = s.rE, d = s.rD;
  if (a > e.len) {
    if (!s.nE) { s.nE = chooseNext(s, e, d); s.nD = chooseDir(s, e, d, s.nE); }
    a -= e.len; e = s.nE; d = s.nD;
    if (a > e.len) a = e.len;
  }
  edgeAt(e, d > 0 ? a : e.len - a);
  if (d < 0) { _etx = -_etx; _etz = -_etz; }
}
function nearbyEdgeFor(s) {
  // the car has left its route: find the closest edge around it
  var ci = Math.floor(s.x / CHK), cj = Math.floor(s.z / CHK), best = null, bd = 1e9, ba = 0;
  for (var i = ci - 2; i <= ci + 1; i++) for (var j = cj - 2; j <= cj + 1; j++) for (var dir = 0; dir < 2; dir++) {
    var e = getEdge(i, j, dir); if (!e) continue;
    var d = edgeProject(e, s.x, s.z);
    if (d < bd) { bd = d; best = e; ba = _pa; }
  }
  if (!best) return;
  edgeAt(best, ba);
  var fx = Math.sin(s.h), fz = Math.cos(s.h);
  s.rE = best; s.rD = (_etx * fx + _etz * fz) >= 0 ? 1 : -1; s.nE = null;
  s.laneT = laneFor(best);
}

// ---- input ----
var keys = { l: 0, r: 0, u: 0, d: 0, hb: 0 };
var tX = new Float64Array(8), tY = new Float64Array(8), tN = 0, listening = false, hornQ = 0, lastTouchT = -9;
function onKey(e, down) {
  if (state.currentMode !== MODE) return;
  var k = e.key, used = true;
  if (k === 'ArrowLeft' || k === 'a' || k === 'A') keys.l = down;
  else if (k === 'ArrowRight' || k === 'd' || k === 'D') keys.r = down;
  else if (k === 'ArrowUp' || k === 'w' || k === 'W') keys.u = down;
  else if (k === 'ArrowDown' || k === 's' || k === 'S') keys.d = down;
  else if (k === ' ') keys.hb = down;
  else if ((k === 'h' || k === 'H' || k === 'f' || k === 'F') && down) hornQ = 1;
  else used = false;
  if (used) { e.preventDefault(); if (S) S.lastInput = state.time; }
}
function onKeyDown(e) { onKey(e, 1); }
function onKeyUp(e) { onKey(e, 0); }
function readTouches(e) {
  tN = 0;
  for (var i = 0; i < e.touches.length && i < 8; i++) { tX[tN] = e.touches[i].clientX; tY[tN] = e.touches[i].clientY; tN++; }
  lastTouchT = state.time;
}
function onTouchStart(e) {
  if (state.currentMode !== MODE) return;
  readTouches(e);
  if (S) S.lastInput = state.time;
  for (var i = 0; i < e.changedTouches.length; i++) {
    if (inButton(e.changedTouches[i].clientX, e.changedTouches[i].clientY) === 2) hornQ = 1;
  }
}
function onTouchMove(e) { if (state.currentMode === MODE) { readTouches(e); if (S) S.lastInput = state.time; } }
function onTouchEnd(e) { if (state.currentMode === MODE) readTouches(e); }
function listen(on) {
  var cv = state.canvas;
  if (!cv || on === listening) return;
  var f = on ? 'addEventListener' : 'removeEventListener';
  cv[f]('touchstart', onTouchStart, on ? { passive: true } : undefined);
  cv[f]('touchmove', onTouchMove, on ? { passive: true } : undefined);
  cv[f]('touchend', onTouchEnd);
  cv[f]('touchcancel', onTouchEnd);
  window[f]('keydown', onKeyDown);
  window[f]('keyup', onKeyUp);
  listening = on;
  if (!on) { keys.l = keys.r = keys.u = keys.d = keys.hb = 0; tN = 0; }
}
// buttons: 1 brake (bottom left, touch screens), 2 horn (bottom right)
var BTN = { by0: 0, by1: 0, bx0: 0, bx1: 0, hx0: 0, hx1: 0, touch: false };
function layoutButtons() {
  var g = G;
  BTN.touch = state.isMobile || ('ontouchstart' in window);
  BTN.by0 = g.h - 4; BTN.by1 = g.h - 2;
  BTN.hx1 = g.w - 3; BTN.hx0 = BTN.hx1 - 9;
  BTN.bx0 = 2; BTN.bx1 = 12;
}
function inButton(px, py) {
  if (!G) return 0;
  var c = px / G.cw, r = (py - state.NAV_H) / G.ch;
  if (r < BTN.by0 - 1.5 || r > BTN.by1 + 1.5) return 0;
  if (c >= BTN.hx0 - 1.5 && c <= BTN.hx1 + 1.5) return 2;
  if (BTN.touch && c >= BTN.bx0 - 1.5 && c <= BTN.bx1 + 1.5) return 1;
  return 0;
}

var STEP = 1 / 60;
function simStep() {
  var s = S, dt = STEP;
  s.t += dt;
  // ---- controls: manual input, or the autopilot when nobody has touched it for a while
  var sl = 0, sr = 0, brake = keys.d, gas = keys.u, hb = keys.hb;
  if (tN > 0) {
    for (var i = 0; i < tN; i++) {
      var b = inButton(tX[i], tY[i]);
      if (b === 1) brake = 1; else if (b === 0) { if (tX[i] < G.PW / 2) sl = 1; else sr = 1; }
    }
  } else if (pointer.down && state.time - lastTouchT > 0.6) {
    var bm = inButton(pointer.x, pointer.y);
    if (bm === 1) brake = 1; else if (bm === 0) { if (pointer.x < G.PW / 2) sl = 1; else sr = 1; }
    s.lastInput = state.time;
  }
  var steerIn = (keys.r || sr ? 1 : 0) - (keys.l || sl ? 1 : 0);
  var idle = state.time - s.lastInput;
  var autoT = idle > 3.5 ? 1 : 0;
  s.autoK += (autoT - s.autoK) * (autoT ? dt / 1.2 : dt / 0.08);
  if (s.autoK < 0) s.autoK = 0; if (s.autoK > 1) s.autoK = 1;

  var fx = Math.sin(s.h), fz = Math.cos(s.h), rtx = -fz, rtz = fx;
  var vf = s.vx * fx + s.vz * fz, vl = s.vx * rtx + s.vz * rtz;

  // ---- the route: where am I on it
  if (!s.rE) nearbyEdgeFor(s);
  var e = s.rE, dd = edgeProject(e, s.x, s.z), a = s.rD > 0 ? _pa : e.len - _pa;
  if (dd > 30 || (a >= e.len - 0.5 && !s.nE && dd > 12)) { nearbyEdgeFor(s); e = s.rE; dd = edgeProject(e, s.x, s.z); a = s.rD > 0 ? _pa : e.len - _pa; }
  if (a >= e.len - 0.6) {
    if (!s.nE) { s.nE = chooseNext(s, e, s.rD); s.nD = chooseDir(s, e, s.rD, s.nE); }
    s.visited[s.vN++ & 15] = e.key;
    s.rE = s.nE; s.rD = s.nD; s.nE = null; e = s.rE;
    s.laneT = laneFor(e); s.overtake = 0;
    dd = edgeProject(e, s.x, s.z); a = s.rD > 0 ? _pa : e.len - _pa;
  }
  // ---- autopilot: pure pursuit on the lane, slows for bends, junctions and traffic
  var speed = Math.hypot(s.vx, s.vz);
  var look = 7 + Math.max(vf, 0) * 0.55;
  var cruise = e.cls === CLS_HIGHWAY ? 26 : e.cls === CLS_CITY ? 15 : 18;
  var toEnd = e.len - a;
  if (toEnd < 32) {
    if (!s.nE) { s.nE = chooseNext(s, e, s.rD); s.nD = chooseDir(s, e, s.rD, s.nE); }
    routeAt(s, e.len - 0.1); var t1x = _etx, t1z = _etz;
    routeAt(s, e.len + 6); var turn = 1 - (t1x * _etx + t1z * _etz);
    cruise = Math.min(cruise, mix(cruise, 8.5, clamp(turn * 1.6, 0, 1) * clamp(1.4 - toEnd / 32, 0, 1)));
  }
  // traffic ahead in my lane
  var gap = 1e9, gapV = 0, oncomingNear = false;
  for (i = 0; i < NAI; i++) {
    if (!s.aOn[i]) continue;
    var dx = s.aX[i] - s.x, dz = s.aZ[i] - s.z, lon = dx * fx + dz * fz, lat = dx * rtx + dz * rtz;
    var same = Math.cos(s.aH[i] - s.h) > 0.3;
    if (same && lon > 2 && lon < 40 && Math.abs(lat - (s.lane - 1.8) * 0) < 2.3 && Math.abs(lat) < 2.3) { if (lon < gap) { gap = lon; gapV = s.aV[i]; } }
    if (!same && lon > -6 && lon < 110 && lat < 1 && lat > -9) oncomingNear = true;
  }
  if (gap < 30 && gapV < vf - 1) {
    // overtake if the way is clear, otherwise follow
    if (e.cls === CLS_HIGHWAY) { s.laneT = 1.8; s.overtake = 3; }
    else if (!oncomingNear && toEnd > 70 && e.cls !== CLS_CITY) { s.laneT = -1.8; s.overtake = 2.5; }
    else cruise = Math.min(cruise, gapV + (gap - 10) * 0.4);
  }
  if (s.overtake > 0) { s.overtake -= dt; if (s.overtake <= 0 || (s.laneT < 0 && oncomingNear && gap > 12)) { s.laneT = laneFor(e); s.overtake = 0; } }
  s.lane += (s.laneT - s.lane) * (1 - Math.exp(-dt / 0.7));
  routeAt(s, a + look);
  var tgx = _ex + (-_etz) * s.lane, tgz = _ez + _etx * s.lane;
  var ddx = tgx - s.x, ddz = tgz - s.z, tl = Math.hypot(ddx, ddz) || 1;
  var tlat = (ddx * rtx + ddz * rtz), tlon = ddx * fx + ddz * fz;
  var apSteer = clamp(Math.atan2(2 * 2.6 * tlat, tl * tl) / 0.5, -1, 1);
  if (tlon < 0) apSteer = tlat >= 0 ? 1 : -1;
  var apThr = clamp((cruise - vf) * 0.25, -1, 1);

  // ---- blend manual and autopilot
  var k = s.autoK;
  var steerT = mix(steerIn, apSteer, k);
  var thr;
  if (brake) thr = -1;
  else if (gas) thr = 1;
  else thr = mix(clamp((17 - vf) * 0.2, -0.3, 0.8), apThr, k);
  s.steer += (steerT - s.steer) * (1 - Math.exp(-dt / (k > 0.5 ? 0.12 : 0.09)));
  brakeOn = thr < -0.2 ? 1 : 0;

  // ---- physics: a bicycle model with lateral grip and a handbrake drift
  roadInfo(s.x, s.z);
  s.onRoad = _rd < HALFW[_rc || 1] + 0.6 ? 1 : 0;
  var maxD = 0.6 / (1 + Math.abs(vf) / 16);
  var delta = s.steer * maxD;
  var yaw = vf / 2.6 * Math.tan(delta) * (hb ? 1.5 : 1);
  s.yawRate += (yaw - s.yawRate) * (1 - Math.exp(-dt / 0.06));
  s.h -= s.yawRate * dt;
  var vmax = s.onRoad ? (gas ? 38 : 30) : 15;
  if (thr > 0) vf += thr * 8 * (1 - clamp(vf / vmax, 0, 1)) * dt;
  else if (thr < 0) { if (vf > 0.5) vf += thr * 16 * dt; else vf = Math.max(vf - 4 * dt, -7); }
  vf -= vf * (s.onRoad ? 0.03 : 0.5) * dt;
  if (!s.onRoad && vf > vmax) vf -= (vf - vmax) * 1.5 * dt;
  var grip = hb ? 1.2 : s.onRoad ? 9 : 5;
  vl *= Math.exp(-dt * grip);
  // the turn pushes the car out a little: drift shows as slip
  vl += -s.yawRate * vf * 0.04 * dt * (hb ? 6 : 1);
  fx = Math.sin(s.h); fz = Math.cos(s.h); rtx = -fz; rtz = fx;
  s.vx = fx * vf + rtx * vl; s.vz = fz * vf + rtz * vl;
  s.x += s.vx * dt; s.z += s.vz * dt;
  s.slip = Math.abs(vl);
  var moved = Math.hypot(s.vx, s.vz) * dt;
  s.dist += moved;
  if (s.dist > 18) { s.dist -= 18; s.cash += 1; }

  // dust off the rear wheels: drifting, or on the verge
  if ((s.slip > 2.2 || (!s.onRoad && speed > 6)) && Math.random() < 0.9) {
    for (var q = 0; q < 2; q++) {
      var side = q ? 1 : -1;
      spawnP(K_DUST, s.x - fx * 1.6 + rtx * 0.9 * side, 0.2, s.z - fz * 1.6 + rtz * 0.9 * side,
        -s.vx * 0.15 + gauss() * 0.8, 0.6 + Math.random() * 0.8, -s.vz * 0.15 + gauss() * 0.8, 0.8 + Math.random() * 0.7);
    }
  }
  if (s.slip > 4 && s.onRoad && Math.random() < 0.5) spawnP(K_SPARK, s.x - fx * 2, 0.2, s.z - fz * 2, gauss() * 2, 1 + Math.random() * 2, gauss() * 2, 0.4);

  // ---- horn: flash the high beams; the car ahead gets out of the way
  if (hornQ) {
    hornQ = 0; s.flash = 0.7; s.horn = 1.0; s.lastInput = state.time;
    for (i = 0; i < NAI; i++) if (s.aOn[i]) {
      var hx = s.aX[i] - s.x, hz = s.aZ[i] - s.z, hl = hx * fx + hz * fz;
      if (hl > 0 && hl < 45 && Math.abs(hx * rtx + hz * rtz) < 3) s.aVt[i] = Math.max(s.aVt[i], 24), s.aV[i] += 3;
    }
  }
  s.flash = Math.max(0, s.flash - dt); s.horn = Math.max(0, s.horn - dt);
  s.shake *= Math.exp(-dt / 0.3); s.hitCool = Math.max(0, s.hitCool - dt); s.popT = Math.max(0, s.popT - dt);

  trafficStep(dt);
  particlesStep(dt);
  // the odd arc off a pylon insulator
  s.sparkT -= dt; s.sparkL = Math.max(0, s.sparkL - dt);
}

// ---- traffic on the same road graph ----
function spawnAI(s, i) {
  // pick an edge near the car, somewhere out of the immediate view
  var fx = Math.sin(s.h), fz = Math.cos(s.h);
  for (var tries = 0; tries < 14; tries++) {
    var ci = Math.floor((s.x + fx * 70) / CHK) + ((Math.random() * 3) | 0) - 1, cj = Math.floor((s.z + fz * 70) / CHK) + ((Math.random() * 3) | 0) - 1;
    var e = getEdge(ci, cj, Math.random() < 0.5 ? 0 : 1);
    if (!e) continue;
    if (tries < 4 && s.rE && e !== s.rE) continue;   // prefer my own road: that's where traffic reads
    var d = Math.random() < 0.5 ? 1 : -1, sa = Math.random() * e.len;
    edgeAt(e, d > 0 ? sa : e.len - sa);
    var dx = _ex - s.x, dz = _ez - s.z, dist = Math.hypot(dx, dz), lon = dx * fx + dz * fz;
    if (dist < 55 || dist > 170 || (lon < 0 && dist < 80)) continue;
    var ok = true;
    for (var j = 0; j < NAI; j++) if (j !== i && s.aOn[j] && Math.hypot(s.aX[j] - _ex, s.aZ[j] - _ez) < 14) ok = false;
    if (!ok) continue;
    s.aE[i] = e; s.aD[i] = d; s.aS[i] = sa; s.aOn[i] = 1; s.aNear[i] = 0;
    s.aType[i] = i === 0 ? 1 : 0;
    s.aCol[i] = (Math.random() * AI_COLS.length) | 0;
    var base = e.cls === CLS_HIGHWAY ? 22 : e.cls === CLS_CITY ? 11 : 14;
    s.aVt[i] = base * (0.75 + 0.35 * Math.random()) * (s.aType[i] ? 0.8 : 1); s.aV[i] = s.aVt[i];
    s.aLane[i] = e.cls === CLS_HIGHWAY ? (Math.random() < 0.6 ? 5.4 : 1.8) : 1.8;
    aiPos(s, i);
    return;
  }
}
function aiPos(s, i) {
  var e = s.aE[i], d = s.aD[i];
  edgeAt(e, d > 0 ? s.aS[i] : e.len - s.aS[i]);
  var tx = d > 0 ? _etx : -_etx, tz = d > 0 ? _etz : -_etz;
  s.aX[i] = _ex + (-tz) * s.aLane[i]; s.aZ[i] = _ez + tx * s.aLane[i]; s.aH[i] = Math.atan2(tx, tz);
}
function trafficStep(dt) {
  var s = S, fx = Math.sin(s.h), fz = Math.cos(s.h), rtx = -fz, rtz = fx;
  var vf = s.vx * fx + s.vz * fz;
  for (var i = 0; i < NAI; i++) {
    if (!s.aOn[i]) { if (Math.random() < 0.05) spawnAI(s, i); continue; }
    var e = s.aE[i];
    // follow the car ahead on the same edge and lane
    var vt = s.aVt[i];
    for (var j = 0; j < NAI; j++) {
      if (j === i || !s.aOn[j] || s.aE[j] !== e || s.aD[j] !== s.aD[i] || Math.abs(s.aLane[j] - s.aLane[i]) > 1) continue;
      var gp = s.aS[j] - s.aS[i];
      if (gp > 0 && gp < 25) vt = Math.min(vt, s.aV[j] + (gp - 10) * 0.5);
    }
    // and don't drive through the player
    var px = s.x - s.aX[i], pz = s.z - s.aZ[i], ah = s.aH[i], afx = Math.sin(ah), afz = Math.cos(ah);
    var plon = px * afx + pz * afz, plat = px * (-afz) + pz * afx;
    if (plon > 0 && plon < 22 && Math.abs(plat) < 2.4) vt = Math.min(vt, Math.max(0, (plon - 7) * 0.8));
    s.aV[i] += clamp(vt - s.aV[i], -9 * dt, 4 * dt);
    if (s.aV[i] < 0) s.aV[i] = 0;
    s.aS[i] += s.aV[i] * dt;
    if (s.aS[i] >= e.len) {
      var d = s.aD[i], ni = d > 0 ? e.ib : e.ia, nj = d > 0 ? e.jb : e.ja;
      nodeEdges(ni, nj);
      var pick = -1, cnt = 0;
      for (var k = 0; k < NE_N; k++) if (NE_E[k] !== e) cnt++;
      var want = (Math.random() * cnt) | 0;
      for (k = 0; k < NE_N; k++) if (NE_E[k] !== e) { if (want-- === 0) { pick = k; break; } }
      if (pick < 0) { s.aD[i] = -d; s.aS[i] = 0; }
      else {
        var ne = NE_E[pick];
        s.aE[i] = ne; s.aD[i] = NE_D[pick]; s.aS[i] = 0;
        s.aLane[i] = ne.cls === CLS_HIGHWAY ? (s.aLane[i] > 3 ? 5.4 : 1.8) : 1.8;
        var base = ne.cls === CLS_HIGHWAY ? 22 : ne.cls === CLS_CITY ? 11 : 14;
        s.aVt[i] = base * (0.8 + 0.3 * Math.random());
      }
    }
    aiPos(s, i);
    var dx = s.aX[i] - s.x, dz = s.aZ[i] - s.z, dist = Math.hypot(dx, dz);
    if (dist > 190) { s.aOn[i] = 0; continue; }
    // near misses and bumps
    var lon = dx * fx + dz * fz, lat = dx * rtx + dz * rtz;
    var halfL = s.aType[i] ? 6.4 : 2.2;
    s.aCool[i] = Math.max(0, s.aCool[i] - dt);
    if (Math.abs(lon) < halfL + 2.1 && Math.abs(lat) < 1.85) {
      if (s.hitCool <= 0) {
        s.hitCool = 0.6; s.shake = Math.max(s.shake, 0.9);
        var push = lat > 0 ? -1 : 1;
        var nvf = vf * 0.45;
        s.vx = fx * nvf + rtx * push * 2.5; s.vz = fz * nvf + rtz * push * 2.5;
        s.aV[i] *= 0.5;
        for (var q = 0; q < 26; q++) spawnP(K_SPARK, s.x + fx * Math.sign(lon) * 2 + rtx * lat * 0.5, 0.7, s.z + fz * Math.sign(lon) * 2 + rtz * lat * 0.5, gauss() * 4, 1 + Math.random() * 4, gauss() * 4, 0.5 + Math.random() * 0.4);
        s.popTxt = 'CRUNCH'; s.popT = 1.0;
        s.aNear[i] = 1;
      }
    } else if (!s.aNear[i] && Math.abs(lon) < halfL + 1.5 && Math.abs(lat) < 3.3) {
      var rel = Math.abs(vf - s.aV[i] * Math.cos(s.aH[i] - s.h));
      if (rel > 7) { s.aNear[i] = 1; s.nearMiss++; s.cash += 5; s.popTxt = 'NEAR MISS +$5'; s.popT = 1.3; }
    }
    if (Math.abs(lon) > 20) s.aNear[i] = 0;
  }
}

function particlesStep(dt) {
  var s = S;
  for (var i = 0; i < NP; i++) {
    var k = s.pK[i]; if (!k) continue;
    s.pAge[i] += dt;
    if (s.pAge[i] >= s.pLife[i]) { s.pK[i] = 0; continue; }
    if (k === K_SPARK) s.pVY[i] -= 9 * dt;
    else { var dm = Math.exp(-dt * 2.4); s.pVX[i] *= dm; s.pVZ[i] *= dm; s.pVY[i] = s.pVY[i] * dm + 0.2 * dt; }
    s.pX[i] += s.pVX[i] * dt; s.pY[i] += s.pVY[i] * dt; s.pZ[i] += s.pVZ[i] * dt;
    if (s.pY[i] < 0.02) { s.pY[i] = 0.02; s.pVY[i] *= -0.3; s.pVX[i] *= 0.6; s.pVZ[i] *= 0.6; }
  }
}

// =====================================================================================
// Scene assembly
// =====================================================================================
var VIS = [], VIS_N = 0;   // edges near the camera focus (array of refs, reused)
var focusX = 0, focusZ = 0;
function gatherEdges(cx, cz, rad) {
  VIS_N = 0;
  var ci = Math.floor(cx / CHK), cj = Math.floor(cz / CHK), rr = Math.ceil(rad / CHK) + 1;
  for (var i = ci - rr; i <= ci + rr; i++) for (var j = cj - rr; j <= cj + rr; j++) for (var dir = 0; dir < 2; dir++) {
    var e = getEdge(i, j, dir); if (!e) continue;
    if (e.maxx < cx - rad || e.minx > cx + rad || e.maxz < cz - rad || e.minz > cz + rad) continue;
    VIS[VIS_N++] = e;
  }
}
var lampN = 0, LAMPMAX = 40;
var lpX = new Float64Array(LAMPMAX), lpZ = new Float64Array(LAMPMAX), lpAX = new Float64Array(LAMPMAX), lpAZ = new Float64Array(LAMPMAX), lpF = new Float32Array(LAMPMAX);
function collectLamps() {
  lampN = 0;
  var t = S.t;
  for (var k = 0; k < VIS_N; k++) {
    var e = VIS[k];
    var sp = e.cls === CLS_CITY ? 26 : e.cls === CLS_HIGHWAY ? 34 : 64;
    for (var a = 16, n = 0; a < e.len - 12; a += sp, n++) {
      var hh = ih(e.key % 100003, n * 7 + 3);
      if (e.cls === CLS_COUNTRY && hh < 0.35) continue;
      for (var side = -1; side <= 1; side += 2) {
        if (e.cls === CLS_COUNTRY && side === -1) continue;
        if (e.cls === CLS_CITY && ((n & 1) ? side < 0 : side > 0)) continue;
        if (lampN >= LAMPMAX) return;
        edgeAt(e, a);
        var rtx = -_etz, rtz = _etx, off = e.hw + (e.cls === CLS_CITY ? 2.2 : 1.4);
        var x = _ex + rtx * off * side, z = _ez + rtz * off * side;
        if (Math.abs(x - focusX) > 120 || Math.abs(z - focusZ) > 120) continue;
        if (roadInfo(x, z) < off - 0.5) continue;     // a crossing road there
        var i = lampN++;
        lpX[i] = x; lpZ[i] = z; lpAX[i] = -rtx * side; lpAZ[i] = -rtz * side;
        lpF[i] = hh > 0.93 ? (Math.sin(t * 23 + hh * 40) > 0.2 || Math.sin(t * 3.1) > 0.6 ? 1 : 0.08) : 1;
      }
    }
  }
}

function buildLights() {
  var s = S;
  nL = 0;
  var fx = Math.sin(s.h), fz = Math.cos(s.h);
  var fl = s.flash > 0 ? 1 : 0;
  flashK = fl ? (Math.sin(s.flash * 40) > -0.3 ? 1 : 0.3) : 0;
  // the player's headlights: one wide amber cone from just behind the bumper
  addLight(s.x + fx * 1.2, 0.75, s.z + fz * 1.2, fx, fz, Math.cos(0.48 + 0.08 * flashK), Math.cos(0.2), 48 + 22 * flashK, 1 / 140, 2.9 + 2.2 * flashK, 1.0, 0.66, 0.26);
  addLight(s.x - fx * 2.5, 0.7, s.z - fz * 2.5, 0, 0, -2, -2, 5.5, 0.4, brakeOn ? 1.6 : 0.8, 1.0, 0.08, 0.05);
  for (var i = 0; i < NAI; i++) {
    if (!s.aOn[i]) continue;
    var ah = s.aH[i], ax = Math.sin(ah), az = Math.cos(ah), hl = s.aType[i] ? 6.2 : 2.0;
    if (Math.abs(s.aX[i] - focusX) > 110 || Math.abs(s.aZ[i] - focusZ) > 110) continue;
    addLight(s.aX[i] + ax * (hl - 0.8), 0.8, s.aZ[i] + az * (hl - 0.8), ax, az, Math.cos(0.45), Math.cos(0.2), 30, 1 / 120, 1.6, 0.95, 0.85, 0.6);
    addLight(s.aX[i] - ax * (hl + 0.5), 0.7, s.aZ[i] - az * (hl + 0.5), 0, 0, -2, -2, 4.5, 0.5, 0.7, 1.0, 0.08, 0.05);
  }
  for (i = 0; i < lampN; i++) {
    addLight(lpX[i] + lpAX[i] * 1.5, 6.2, lpZ[i] + lpAZ[i] * 1.5, 0, 0, -2, -2, 14, 1 / 22, 2.4 * lpF[i], 1.0, 0.58, 0.22);
  }
  if (s.sparkL > 0) addLight(s.sparkX, s.sparkY, s.sparkZ, 0, 0, -2, -2, 26, 1 / 20, 4 * s.sparkL / 0.25, 0.6, 0.8, 1.0);
}

function addCar(x, z, h, cr, cg, cb, own, seed, player) {
  var cs = Math.cos(h), sn = Math.sin(h);
  addLocalBox(x, z, cs, sn, 0, 0.6, 0, 0.92, 0.28, 2.15, player ? M_STRIPE : M_BODY, own, cr, cg, cb, seed);
  addLocalBox(x, z, cs, sn, 0, 0.96, 1.55, 0.88, 0.08, 0.55, player ? M_STRIPE : M_BODY, own, cr, cg, cb, seed);
  addLocalBox(x, z, cs, sn, 0, 1.12, -0.35, 0.8, 0.25, 1.05, M_CABIN, own, cr, cg, cb, seed);
  addLocalBox(x, z, cs, sn, 0, 0.34, 1.35, 0.97, 0.34, 0.36, M_TYRE, own, 0, 0, 0, seed);
  addLocalBox(x, z, cs, sn, 0, 0.34, -1.35, 0.97, 0.34, 0.36, M_TYRE, own, 0, 0, 0, seed);
  addLocalBox(x, z, cs, sn, 0.6, 0.66, 2.16, 0.24, 0.08, 0.04, M_HEAD, own, 0, 0, 0, seed);
  addLocalBox(x, z, cs, sn, -0.6, 0.66, 2.16, 0.24, 0.08, 0.04, M_HEAD, own, 0, 0, 0, seed);
  addLocalBox(x, z, cs, sn, 0.62, 0.7, -2.16, 0.24, 0.07, 0.04, M_TAIL, own, 0, 0, 0, seed);
  addLocalBox(x, z, cs, sn, -0.62, 0.7, -2.16, 0.24, 0.07, 0.04, M_TAIL, own, 0, 0, 0, seed);
}
function addTruck(x, z, h, seed) {
  var cs = Math.cos(h), sn = Math.sin(h), own = O_TRAFFIC;
  addLocalBox(x, z, cs, sn, 0, 1.5, 4.9, 1.2, 1.15, 1.2, M_BODY, own, 0.85, 0.85, 0.8, seed);
  addLocalBox(x, z, cs, sn, 0, 2.15, -1.4, 1.28, 1.65, 4.9, M_TRAILER, own, 0.9, 0.08, 0.06, seed);
  addLocalBox(x, z, cs, sn, 0, 0.5, 4.6, 1.25, 0.5, 0.5, M_TYRE, own, 0, 0, 0, seed);
  addLocalBox(x, z, cs, sn, 0, 0.5, -4.4, 1.3, 0.5, 0.5, M_TYRE, own, 0, 0, 0, seed);
  addLocalBox(x, z, cs, sn, 0, 0.5, -5.5, 1.3, 0.5, 0.5, M_TYRE, own, 0, 0, 0, seed);
  addLocalBox(x, z, cs, sn, 0.85, 0.95, 6.12, 0.25, 0.1, 0.05, M_HEAD, own, 0, 0, 0, seed);
  addLocalBox(x, z, cs, sn, -0.85, 0.95, 6.12, 0.25, 0.1, 0.05, M_HEAD, own, 0, 0, 0, seed);
  addLocalBox(x, z, cs, sn, 1.0, 0.9, -6.32, 0.2, 0.1, 0.05, M_TAIL, own, 0, 0, 0, seed);
  addLocalBox(x, z, cs, sn, -1.0, 0.9, -6.32, 0.2, 0.1, 0.05, M_TAIL, own, 0, 0, 0, seed);
}

// cull a world point roughly to the view
function onScreen(x, y, z, m) {
  project(x, y, z);
  return _ok && _sx > -m && _sx < G.PW + m && _sy > -m && _sy < G.PH + m;
}

function sceneObjects() {
  var s = S, g = G;
  nB = 0; nS = 0;
  // the player's car first, so scenery can't hide it
  addCar(s.x, s.z, s.h, 0.22, 0.52, 1.0, O_CAR, 0.5, true);
  for (var i = 0; i < NAI; i++) {
    if (!s.aOn[i]) continue;
    if (!onScreen(s.aX[i], 1, s.aZ[i], 260)) continue;
    if (s.aType[i]) addTruck(s.aX[i], s.aZ[i], s.aH[i], i * 0.13);
    else { var c = AI_COLS[s.aCol[i]]; addCar(s.aX[i], s.aZ[i], s.aH[i], c[0], c[1], c[2], O_TRAFFIC, i * 0.13, false); }
  }
  // buildings in city chunks: lots on a 17 m grid, sized to stay off the roads
  var R = 105, LOT = 17;
  var i0 = Math.floor((focusX - R) / LOT), i1 = Math.floor((focusX + R) / LOT), j0 = Math.floor((focusZ - R) / LOT), j1 = Math.floor((focusZ + R) / LOT);
  for (var li = i0; li <= i1; li++) for (var lj = j0; lj <= j1; lj++) {
    var x = (li + 0.5) * LOT, z = (lj + 0.5) * LOT;
    var d = roadInfo(x, z), cl = _rc;
    if (_rz < 0.5 || cl === CLS_COUNTRY) continue;
    var hs = Math.min(7.5, (d - (cl === CLS_HIGHWAY ? 9 : 8.6)) * 0.72);
    if (hs < 2.6) continue;
    var h1 = ih(li * 3 + 7, lj * 5 + 1), h2 = ih(li + 91, lj * 7 + 13);
    if (h1 < 0.12) continue;
    var hy = (4 + h2 * h2 * 22 * clamp((_rz - 0.5) * 4, 0.3, 1)) / 2;
    project(x, 0, z);
    if (!_ok) continue;
    var mg = (hs + hy * 2) * _sh;
    if (_sx < -mg || _sx > G.PW + mg || _sy < -mg || _sy > G.PH + mg) continue;
    var tone = 0.25 + 0.2 * h1;
    addBox(x, hy, z, 1, 0, hs * (0.75 + 0.25 * h1), hy, hs * (0.75 + 0.25 * h2), M_BUILD, O_BUILD, tone, tone * 0.92, tone * 1.15, h1);
  }
  // street walls: facades along city streets, front face on the pavement line
  for (k = 0; k < VIS_N; k++) {
    e = VIS[k];
    if (e.cls !== CLS_CITY) continue;
    var cut = e.hw + 9;
    for (var fa = cut, fn = 0; fa < e.len - cut; fn++) {
      var bw = 4.5 + 2.5 * ih(e.key % 65521, fn * 3 + 1);
      var acx = fa + bw;
      fa += bw * 2 + 0.6;
      if (acx + bw > e.len - cut) break;
      edgeAt(e, acx);
      var ecs = _etz, esn = _etx, ertx = -_etz, ertz = _etx;
      for (var sd = -1; sd <= 1; sd += 2) {
        var hb = ih(e.key % 65521 + sd * 17, fn * 7 + 5);
        if (hb < 0.08) continue;
        var dep = 5 + 3 * hb, off = e.hw + 3.6 + dep;
        var cx2 = _ex + ertx * off * sd, cz2 = _ez + ertz * off * sd;
        if (roadInfo(cx2, cz2) < dep + 3.6 + 4) continue;
        var hy2 = (5 + 22 * Math.pow(ih(fn * 5 + 3, e.key % 9973 + sd), 2) * clamp((e.city - 0.5) * 5, 0.35, 1)) / 2;
        project(cx2, 0, cz2);
        if (!_ok) continue;
        var mg2 = (bw + dep + hy2 * 2) * _sh;
        if (_sx < -mg2 || _sx > G.PW + mg2 || _sy < -mg2 || _sy > G.PH + mg2) continue;
        var tn = 0.24 + 0.22 * hb;
        addBox(cx2, hy2, cz2, ecs, esn, dep, hy2, bw, M_BUILD, O_BUILD, tn, tn * 0.9, tn * 1.2, hb);
      }
    }
  }
  // billboards on the highway and city streets
  for (var k = 0; k < VIS_N; k++) {
    var e = VIS[k];
    if (e.cls === CLS_COUNTRY && ih(e.key % 9973, 5) > 0.35) continue;
    if (ih(e.key % 7919, 11) > 0.6) continue;
    edgeAt(e, e.len * 0.5);
    var off = e.hw + 6, rtx = -_etz, rtz = _etx;
    var bx = _ex + rtx * off, bz = _ez + rtz * off;
    if (roadInfo(bx, bz) < off - 1) continue;
    if (!onScreen(bx, 6, bz, 200)) continue;
    var cs = _etz, sn = _etx;   // facing traffic that comes from the edge start
    var seed = ih(e.key % 104729, 3);
    addBox(bx, 7.2, bz, cs, sn, 3.6, 1.5, 0.15, M_BILL, O_BUILD, 0, 0, 0, seed);
  }
  // trees: a jittered 8 m grid, kept off the roads and out of the city
  var TG = 8, t = s.t;
  i0 = Math.floor((focusX - R) / TG); i1 = Math.floor((focusX + R) / TG); j0 = Math.floor((focusZ - R) / TG); j1 = Math.floor((focusZ + R) / TG);
  for (li = i0; li <= i1; li++) for (lj = j0; lj <= j1; lj++) {
    var th = ih(li * 13 + 5, lj * 17 + 3);
    x = (li + 0.15 + 0.7 * ih(li, lj * 3 + 1)) * TG; z = (lj + 0.15 + 0.7 * ih(li * 5 + 2, lj)) * TG;
    d = roadInfo(x, z);
    var dens = _rz > 0.56 ? 0.06 : 0.42;
    if (th > dens) continue;
    var cr = 1.8 + 1.8 * ih(li * 7, lj * 11 + 4), ch = 2.6 + cr + 2 * ih(li + 3, lj + 9);
    if (d < HALFW[_rc || 1] + 1.2 + cr * 0.7) continue;
    if (pylonNear(x, z, 5)) continue;
    if (!onScreen(x, ch, z, cr * 40 + 80)) continue;
    var blue = ih(li * 3, lj * 3) < 0.4;
    var lr = blue ? 0.30 : 0.42, lgg = blue ? 0.55 : 0.85, lb = blue ? 1.0 : 0.38;
    addSphere(x, ch, z, cr, lr, lgg, lb, th * 7.1);
    if (cr > 2.6) addSphere(x + cr * 0.55, ch - cr * 0.35, z - cr * 0.3, cr * 0.65, lr * 0.9, lgg, lb, th * 3.3);
    // the trunk and a few bare branches, warm brown
    lightAt(x, 1.5, z, 0, 0.3, 0);
    var br = 0.35 * _lr + 0.08, bg = 0.18 * _lg + 0.04, bb = 0.08 * _lb + 0.02;
    stroke3(x, 0, z, x, ch - cr * 0.4, z, br * 1.3, bg * 1.3, bb * 1.3, O_TREE);
    var nb = 3;
    for (var q = 0; q < nb; q++) {
      var an = th * 40 + q * 2.1, bl = cr * 1.15, sw = 0.06 * Math.sin(t * 1.1 + q + th * 9);
      stroke3(x, ch - cr * 0.6, z, x + Math.cos(an + sw) * bl, ch + cr * 0.15 * q, z + Math.sin(an + sw) * bl, 0.55 * _lr + 0.12, 0.25 * _lg + 0.05, 0.1 * _lb + 0.02, O_TREE);
    }
  }
  // bushes and tall grass tufts close in
  var TF = 1.5;
  i0 = Math.floor((s.x - 24) / TF); i1 = Math.floor((s.x + 24) / TF); j0 = Math.floor((s.z - 24) / TF); j1 = Math.floor((s.z + 24) / TF);
  var cnt = 0, cap = g.mob ? 420 : 700;
  for (li = i0; li <= i1 && cnt < cap; li++) for (lj = j0; lj <= j1 && cnt < cap; lj++) {
    var hq = ih(li * 7 + 1, lj * 3 + 2);
    if (hq > 0.55) continue;
    x = (li + ih(li, lj + 7)) * TF; z = (lj + ih(li + 3, lj)) * TF;
    d = roadInfo(x, z);
    if (_rc === CLS_CITY && d < 14) continue;
    if (d < HALFW[_rc || 1] + 0.9) continue;
    if (!onScreen(x, 0.4, z, 10)) continue;
    cnt++;
    var hgt = 0.45 + 0.7 * hq;
    lightAt(x, hgt, z, 0, 0.7, 0.3);
    var sway = 0.18 * Math.sin(t * 1.9 + x * 0.35 + z * 0.21) + 0.08 * Math.sin(t * 3.3 + li);
    var lr2 = 0.35 * _lr, lg2 = 0.75 * _lg, lb2 = 0.35 * _lb;
    stroke3(x, 0, z, x + sway, hgt, z + sway * 0.4, lr2, lg2, lb2, O_GRASS);
    stroke3(x + 0.2, 0, z, x + 0.2 + sway * 1.2 + 0.15, hgt * 0.8, z - 0.1, lr2 * 0.8, lg2 * 0.85, lb2 * 0.8, O_GRASS);
  }
}

// ---- pylons: two families of power lines, running north-south and east-west ----
var PYL_SP = 52, PYL_H = 17;
function pylLineX(k, z) { return k * 470 + 60 + 70 * Math.sin(z / 410 + k * 1.7) + 25 * Math.sin(z / 150 + k); }
function pylLineZ(k, x) { return k * 530 + 130 + 70 * Math.sin(x / 380 + k * 2.3) + 22 * Math.sin(x / 170 + k * 0.7); }
function pylonNear(x, z, r) {
  var k = Math.round((x - 60) / 470), px = pylLineX(k, z);
  if (Math.abs(px - x) < r + 4) return true;
  k = Math.round((z - 130) / 530); var pz = pylLineZ(k, x);
  return Math.abs(pz - z) < r + 4;
}
var PY_X = new Float64Array(64), PY_Z = new Float64Array(64), PY_AX = new Float64Array(64), PY_AZ = new Float64Array(64), PY_ON = new Uint8Array(64), pyN = 0;
function pylonPos(fam, k, m) {
  // returns false if a road is there; the line then just skips a tower
  var x, z, x2, z2;
  if (fam === 0) { z = m * PYL_SP; x = pylLineX(k, z); z2 = z + 5; x2 = pylLineX(k, z2); }
  else { x = m * PYL_SP; z = pylLineZ(k, x); x2 = x + 5; z2 = pylLineZ(k, x2); }
  _ex = x; _ez = z;
  var dl = Math.hypot(x2 - x, z2 - z); _etx = (x2 - x) / dl; _etz = (z2 - z) / dl;
  var d = roadInfo(x, z);
  return d > HALFW[_rc || 1] + 4;
}
function drawPylons() {
  var t = S.t, R = 150;
  pyN = 0;
  for (var fam = 0; fam < 2; fam++) {
    var k = fam === 0 ? Math.round((focusX - 60) / 470) : Math.round((focusZ - 130) / 530);
    var m0 = Math.floor(((fam === 0 ? focusZ : focusX) - R) / PYL_SP), m1 = Math.ceil(((fam === 0 ? focusZ : focusX) + R) / PYL_SP);
    var line = fam === 0 ? pylLineX(k, focusZ) : pylLineZ(k, focusX);
    if (Math.abs(line - (fam === 0 ? focusX : focusZ)) > R) continue;
    var prev = -1;
    for (var m = m0; m <= m1 && pyN < 62; m++) {
      var ok = pylonPos(fam, k, m);
      if (!ok) continue;
      var i = pyN++;
      PY_X[i] = _ex; PY_Z[i] = _ez; PY_AX[i] = -_etz; PY_AZ[i] = _etx; PY_ON[i] = 1;
      drawPylon(PY_X[i], PY_Z[i], _etx, _etz, i);
      if (prev >= 0) drawWires(prev, i, t);
      prev = i;
    }
  }
  // an arc at a random visible insulator now and then
  var s = S;
  if (s.sparkT <= 0 && pyN > 0) {
    s.sparkT = 3 + Math.random() * 5;
    var pi = (Math.random() * pyN) | 0, side = Math.random() < 0.5 ? -1 : 1;
    var ax = PY_X[pi] + PY_AX[pi] * 4.6 * side, az = PY_Z[pi] + PY_AZ[pi] * 4.6 * side;
    if (onScreen(ax, 13, az, 0)) {
      s.sparkX = ax; s.sparkY = 13.2; s.sparkZ = az; s.sparkL = 0.25;
      for (var q = 0; q < 30; q++) spawnP(K_SPARK, ax, 13.2, az, gauss() * 3, Math.random() * 3, gauss() * 3, 0.6 + Math.random() * 0.6);
    }
  }
}
var PYC = [0.48, 0.42, 0.85];
var PYL_LV = [0, 3.4, 6.6, 9.6, 12.2, 14.6, PYL_H];
function wd(y) { return 2.3 * (1 - y / PYL_H) + 0.45; }
function drawPylon(x, z, ax, az, idx) {
  // ax, az: along the line; bx, bz: across (the arms)
  var bx = -az, bz = ax;
  if (!onScreen(x, 8, z, 400)) return;
  lightAt(x, 3, z, 0, 0.5, 0);
  var lr = PYC[0] * (0.5 + _lr * 1.5), lg = PYC[1] * (0.5 + _lg * 1.5), lb = PYC[2] * (0.5 + _lb * 1.5);
  for (var li = 0; li < PYL_LV.length - 1; li++) {
    var y0 = PYL_LV[li], y1 = PYL_LV[li + 1], w0 = wd(y0), w1 = wd(y1);
    for (var c = 0; c < 4; c++) {
      var s0 = c & 1 ? 1 : -1, s1 = c & 2 ? 1 : -1;
      // leg
      stroke3(x + ax * w0 * s0 + bx * w0 * s1, y0, z + az * w0 * s0 + bz * w0 * s1, x + ax * w1 * s0 + bx * w1 * s1, y1, z + az * w1 * s0 + bz * w1 * s1, lr, lg, lb, O_WIRE);
    }
    // cross bracing on the two faces that face across the line (most visible), and rings
    for (var f = -1; f <= 1; f += 2) {
      stroke3(x + ax * w0 * f - bx * w0, y0, z + az * w0 * f - bz * w0, x + ax * w1 * f + bx * w1, y1, z + az * w1 * f + bz * w1, lr * 0.8, lg * 0.8, lb * 0.8, O_WIRE);
      stroke3(x + ax * w0 * f + bx * w0, y0, z + az * w0 * f + bz * w0, x + ax * w1 * f - bx * w1, y1, z + az * w1 * f - bz * w1, lr * 0.8, lg * 0.8, lb * 0.8, O_WIRE);
      stroke3(x + bx * w0 * f - ax * w0, y0, z + bz * w0 * f - az * w0, x + bx * w1 * f + ax * w1, y1, z + bz * w1 * f + az * w1, lr * 0.7, lg * 0.7, lb * 0.7, O_WIRE);
    }
    stroke3(x - bx * w1 - ax * w1, y1, z - bz * w1 - az * w1, x + bx * w1 - ax * w1, y1, z + bz * w1 - az * w1, lr * 0.8, lg * 0.8, lb * 0.8, O_WIRE);
    stroke3(x - bx * w1 + ax * w1, y1, z - bz * w1 + az * w1, x + bx * w1 + ax * w1, y1, z + bz * w1 + az * w1, lr * 0.8, lg * 0.8, lb * 0.8, O_WIRE);
  }
  // cross arms with their braces and hanging insulators
  for (var arm = 0; arm < 2; arm++) {
    var ya = arm ? 14.6 : 12.2, span = arm ? 3.6 : 4.6, w = wd(ya);
    for (var sd = -1; sd <= 1; sd += 2) {
      stroke3(x + bx * w * sd, ya, z + bz * w * sd, x + bx * span * sd, ya, z + bz * span * sd, lr, lg, lb, O_WIRE);
      stroke3(x + bx * w * sd, ya - 1.4, z + bz * w * sd, x + bx * span * sd, ya, z + bz * span * sd, lr * 0.8, lg * 0.8, lb * 0.8, O_WIRE);
      stroke3(x + bx * span * sd, ya, z + bz * span * sd, x + bx * span * sd, ya - 0.9, z + bz * span * sd, 0.7, 0.75, 0.9, O_WIRE);
    }
  }
}
function drawWires(i0, i1, t) {
  var x0 = PY_X[i0], z0 = PY_Z[i0], x1 = PY_X[i1], z1 = PY_Z[i1];
  var span = Math.hypot(x1 - x0, z1 - z0);
  if (span > PYL_SP * 3.2) return;
  var sag = 2.2 + span * 0.02;
  for (var wv = 0; wv < 5; wv++) {
    var off, y;
    if (wv === 4) { off = 0; y = PYL_H; }
    else { off = (wv & 1 ? 1 : -1) * (wv < 2 ? 4.6 : 3.6); y = (wv < 2 ? 12.2 : 14.6) - 0.9; }
    var ax0 = x0 + PY_AX[i0] * off, az0 = z0 + PY_AZ[i0] * off, ax1 = x1 + PY_AX[i1] * off, az1 = z1 + PY_AZ[i1] * off;
    var px = ax0, py = y, pz = az0, N = 9;
    var gl = 0.32 + (wv === 4 ? 0 : 0.05);
    for (var q = 1; q <= N; q++) {
      var u = q / N, sw = 0.12 * Math.sin(t * 0.9 + wv);
      var nx = ax0 + (ax1 - ax0) * u, nz = az0 + (az1 - az0) * u, ny = y - 4 * sag * u * (1 - u) + sw * u * (1 - u) * 4;
      stroke3(px, py, pz, nx, ny, nz, gl * 1.1, gl, gl * 1.8, O_WIRE);
      px = nx; py = ny; pz = nz;
    }
  }
}
function drawLamps() {
  var g = G;
  for (var i = 0; i < lampN; i++) {
    var x = lpX[i], z = lpZ[i], hx = x + lpAX[i] * 1.6, hz = z + lpAZ[i] * 1.6;
    if (!onScreen(x, 4, z, 200)) continue;
    stroke3(x, 0, z, x, 6.4, z, 0.32, 0.3, 0.36, O_LAMP);
    stroke3(x, 6.4, z, hx, 6.5, hz, 0.32, 0.3, 0.36, O_LAMP);
    project(hx, 6.3, hz);
    if (_ok) {
      var f = lpF[i];
      plot(_sx, _sy, _vz - 0.3, 64, 1.3 * f + 0.1, 0.85 * f + 0.05, 0.4 * f + 0.05, O_LAMP);
      if (f > 0.5) addGlow(_sx, _sy, 3.2 * g.cw * Math.min(2, _sh / 40 + 0.6), 0.55, 0.32, 0.1);
    }
  }
}

// ---- screen-space glows: lamp heads, headlights, tail lights ----
var MAXG = 80, gX = new Float64Array(MAXG), gY = new Float64Array(MAXG), gRd = new Float64Array(MAXG), gR = new Float32Array(MAXG), gG = new Float32Array(MAXG), gB = new Float32Array(MAXG), nG = 0;
function addGlow(x, y, rad, r, g, b) {
  if (nG >= MAXG) return;
  var i = nG++; gX[i] = x; gY[i] = y; gRd[i] = rad; gR[i] = r; gG[i] = g; gB[i] = b;
}
function vehLampGlows(x, z, h, hl, k) {
    var g = G, fx = Math.sin(h), fz = Math.cos(h), rtx = -fz, rtz = fx;
    for (var sd = -1; sd <= 1; sd += 2) {
      project(x + fx * (hl + 0.1) + rtx * 0.6 * sd, 0.68, z + fz * (hl + 0.1) + rtz * 0.6 * sd);
      if (_ok) addGlow(_sx, _sy, g.cw * 2.2 * k, 0.5 * k, 0.4 * k, 0.15 * k);
      project(x - fx * (hl + 0.1) + rtx * 0.62 * sd, 0.7, z - fz * (hl + 0.1) + rtz * 0.62 * sd);
      if (_ok) addGlow(_sx, _sy, g.cw * 1.6, 0.35, 0.02, 0.01);
    }
}
function vehicleGlows() {
  var s = S, g = G;
  vehLampGlows(s.x, s.z, s.h, 2.16, 1 + flashK * 1.2);
  for (var i = 0; i < NAI; i++) if (s.aOn[i]) vehLampGlows(s.aX[i], s.aZ[i], s.aH[i], s.aType[i] ? 6.2 : 2.16, 0.8);
  if (s.sparkL > 0) { project(s.sparkX, s.sparkY, s.sparkZ); if (_ok) addGlow(_sx, _sy, g.cw * 9, 0.4, 0.6, 1.0); }
}
function applyGlows() {
  var g = G, W = g.w, H = g.h;
  for (var i = 0; i < nG; i++) {
    var rad = gRd[i], cx = gX[i], cy = gY[i];
    var c0 = Math.max(0, Math.floor((cx - rad) / g.cw)), c1 = Math.min(W - 1, Math.floor((cx + rad) / g.cw));
    var r0 = Math.max(0, Math.floor((cy - rad) / g.ch)), r1 = Math.min(H - 1, Math.floor((cy + rad) / g.ch));
    for (var r = r0; r <= r1; r++) for (var c = c0; c <= c1; c++) {
      var dx = ((c + 0.5) * g.cw - cx) / rad, dy = ((r + 0.5) * g.ch - cy) / rad, q = 1 - (dx * dx + dy * dy);
      if (q <= 0) continue;
      q *= q;
      var id = r * W + c;
      if (g.chars[id] === 0) { if (q < 0.08) continue; g.chars[id] = q > 0.5 ? 42 : q > 0.25 ? 43 : 58; g.r[id] = 0; g.gg[id] = 0; g.b[id] = 0; g.owner[id] = O_FX; }
      g.r[id] += gR[i] * q; g.gg[id] += gG[i] * q; g.b[id] += gB[i] * q;
    }
  }
}

function drawParticles() {
  var s = S;
  for (var i = 0; i < NP; i++) {
    var k = s.pK[i]; if (!k) continue;
    project(s.pX[i], s.pY[i], s.pZ[i]); if (!_ok) continue;
    var u = s.pAge[i] / s.pLife[i];
    if (k === K_SPARK) {
      var f = 1 - u;
      plot(_sx, _sy, _vz - 0.5, u < 0.3 ? 42 : 39, 1.4 * f, 1.1 * f, 0.5 * f, O_FX);
    } else {
      lightAt(s.pX[i], s.pY[i], s.pZ[i], 0, 1, 0);
      var m = (1 - u) * 1.2;
      plot(_sx, _sy, _vz - 0.2, u < 0.3 ? 64 : u < 0.6 ? 111 : 46, 0.75 * _lr * m + 0.04, 0.6 * _lg * m + 0.03, 0.42 * _lb * m + 0.02, O_FX);
    }
  }
}

// =====================================================================================
// Ground + sky: one ray per cell, the road field for material, tile-culled lights
// =====================================================================================
function groundPass() {
  var g = G, W = g.w, H = g.h, TS = g.TS, tw = g.tw, th = g.th;
  var t = S.t;
  // per tile: which lights can reach it
  for (var ty = 0; ty < th; ty++) for (var tx = 0; tx < tw; tx++) {
    var ti = ty * tw + tx, mnx = 1e9, mxx = -1e9, mnz = 1e9, mxz = -1e9, all = 0;
    for (var cc = 0; cc < 4; cc++) {
      var col = Math.min(W - 1, tx * TS + (cc & 1 ? TS : 0)), row = Math.min(H - 1, ty * TS + (cc & 2 ? TS : 0));
      var a = g.colA[col], b = g.rowB[row];
      var dx = FX + RX * a + UX * b, dy = FY + RY * a + UY * b, dz = FZ + RZ * a + UZ * b;
      if (dy > -0.01) { all = 1; break; }
      var t0 = -CY / dy;
      if (t0 > 400) { all = 1; break; }
      var x = CX + t0 * dx, z = CZ + t0 * dz;
      if (x < mnx) mnx = x; if (x > mxx) mxx = x; if (z < mnz) mnz = z; if (z > mxz) mxz = z;
    }
    var n = 0, base = ti * MAXL;
    for (var li = 0; li < nL; li++) {
      if (!all) {
        var rr = Lr2[li] - Ly[li] * Ly[li]; if (rr <= 0) continue;
        var rad = Math.sqrt(rr);
        var qx = Lx[li] < mnx ? mnx : Lx[li] > mxx ? mxx : Lx[li], qz = Lz[li] < mnz ? mnz : Lz[li] > mxz ? mxz : Lz[li];
        if ((qx - Lx[li]) * (qx - Lx[li]) + (qz - Lz[li]) * (qz - Lz[li]) > rr) continue;
      }
      g.tileL[base + n++] = li;
    }
    g.tileN[ti] = n;
  }
  var sw1 = t * 1.9;
  for (var r = 0; r < H; r++) {
    var bb = g.rowB[r], trow = ((r / TS) | 0) * tw;
    for (var c = 0; c < W; c++) {
      var id = r * W + c;
      var aa = g.colA[c];
      var dx2 = FX + RX * aa + UX * bb, dy2 = FY + RY * aa + UY * bb, dz2 = FZ + RZ * aa + UZ * bb;
      if (dy2 > -0.004) {
        if (g.chars[id]) continue;
        sky(id, dx2, dy2, dz2);
        continue;
      }
      var tt = -CY / dy2;
      if (!(tt < g.zbuf[id])) continue;
      if (tt > 260) { continue; }
      var x2 = CX + tt * dx2, z2 = CZ + tt * dz2;
      var d = roadInfo(x2, z2), cls = _rc, hw = HALFW[cls || 1];
      var hq = ih(Math.floor(x2 * 4), Math.floor(z2 * 4));
      // material albedo and glyph style: 0 ramp, 1 grass blades, 2 fixed glyph
      var ar, ag, ab, style = 0, code = 0;
      if (d < hw) {
        var nz = vnoise(x2 * 0.9, z2 * 0.9);
        var mk = 0.55 + 0.6 * nz;
        ar = 0.42 * mk; ag = 0.38 * mk; ab = 0.34 * mk;
        if (!_rj) {
          var ph = _ra % 8;
          if (cls === CLS_HIGHWAY) {
            if (d > 0.1 && d < 0.32) { ar = 1.1; ag = 0.85; ab = 0.25; style = 2; code = 61; }
            else if (Math.abs(d - 3.65) < 0.14 && ph < 4) { ar = 0.9; ag = 0.9; ab = 0.85; style = 2; code = 124; }
            else if (Math.abs(d - (hw - 0.35)) < 0.14) { ar = 0.85; ag = 0.85; ab = 0.8; style = 2; code = 124; }
          } else if (d < 0.14 && ph < 3.6) { ar = 1.1; ag = 0.85; ab = 0.25; style = 2; code = 124; }
          else if (cls === CLS_CITY && Math.abs(d - (hw - 0.3)) < 0.12) { ar = 0.8; ag = 0.8; ab = 0.78; style = 2; code = 46; }
        } else if (cls === CLS_CITY && d > hw - 2.6 && d < hw - 0.8 && (_ra % 1.2) < 0.55) {
          ar = 0.85; ag = 0.85; ab = 0.82; style = 2; code = 61;   // zebra at the junction
        }
      } else if (cls === CLS_CITY && d < hw + 3.2) {
        ar = 0.42; ag = 0.42; ab = 0.46; // pavement slabs
        if (d < hw + 0.25) { style = 2; code = 61; ar = 0.6; ag = 0.6; ab = 0.62; }
        else if ((_ra % 1.6) < 0.18) { style = 2; code = 45; }
      } else if (cls === CLS_HIGHWAY && d < hw + 1.2) {
        ar = 0.4; ag = 0.36; ab = 0.32;
        if (d > hw + 0.55 && d < hw + 0.9) { style = 2; code = 61; ar = 0.7; ag = 0.7; ab = 0.75; }  // guard rail
      } else if (d < hw + 1.4) {
        ar = 0.55; ag = 0.42; ab = 0.26;   // dirt verge
      } else if (_rz > 0.5 && cls === CLS_CITY) {
        ar = 0.22; ag = 0.26; ab = 0.2; style = hq > 0.6 ? 1 : 0;   // scrappy lots
      } else {
        style = 1;
        var bl = vnoise(x2 * 0.08, z2 * 0.08);
        ar = 0.26 - 0.08 * bl; ag = 0.72 - 0.15 * bl; ab = 0.22 + 0.4 * bl;
      }
      // light: moon + the tile's lights, ground normal = up
      var lr = AMB_R + MOON_R * MOONY, lg = AMB_G + MOON_G * MOONY, lb = AMB_B + MOON_B * MOONY;
      var tb = (trow + ((c / TS) | 0)) * MAXL, tn = g.tileN[trow + ((c / TS) | 0)];
      for (var q = 0; q < tn; q++) {
        var L = g.tileL[tb + q];
        var lx = x2 - Lx[L], ly = -Ly[L], lz = z2 - Lz[L], d2 = lx * lx + ly * ly + lz * lz;
        if (d2 > Lr2[L]) continue;
        var dd = Math.sqrt(d2) + 1e-6, cone = 1, ndl;
        if (Lspot[L]) {
          var hd = Math.sqrt(lx * lx + lz * lz) + 1e-6, ca = (lx * Ldx[L] + lz * Ldz[L]) / hd;
          if (ca < Lc0[L]) continue;
          cone = ca >= Lc1[L] ? 1 : (ca - Lc0[L]) / (Lc1[L] - Lc0[L]); cone *= cone;
          ndl = 1;
        } else ndl = 0.25 + 0.75 * (-ly / dd);
        var f = LI[L] / (1 + d2 * Lk[L]) * (1 - d2 / Lr2[L]) * cone * ndl;
        lr += LR[L] * f; lg += LG[L] * f; lb += LB[L] * f;
      }
      var fog = tt > 90 ? clamp(1.6 - tt / 150, 0.1, 1) : 1;
      var src = lr + lg + lb - AMB3;   // light from actual sources, not the moon
      var blot = vnoise(x2 * 1.7, z2 * 1.7);
      var tex = (0.45 + 0.85 * blot) * (0.8 + 0.4 * hq);
      var rr2 = ar * lr * fog, gg2 = ag * lg * fog, bb2 = ab * lb * fog;
      if (style === 2) { g.chars[id] = code; }
      else if (style === 1) {
        var sw = Math.sin(sw1 + x2 * 0.35 + z2 * 0.21) * 0.6 + (hq - 0.5);
        g.chars[id] = hq < 0.18 ? GRASS_ALT[(hq * 22 | 0) & 3] : sw < -0.45 ? C_SL : sw > 0.45 ? C_BS : C_PIPE;
        var tg = 0.55 + 0.9 * blot; rr2 *= tg; gg2 *= tg; bb2 *= tg * 1.2;
        if ((hq > 0.55 || blot < 0.3) && rr2 + gg2 < 0.06) { g.chars[id] = 0; continue; }
      } else {
        rr2 *= tex; gg2 *= tex; bb2 *= tex;
        var lum = (0.3 * rr2 + 0.55 * gg2 + 0.15 * bb2) * 2.0 + (hq - 0.5) * 0.1;
        if (src < 0.12 || lum < 0.1) {
          // unlit ground: mostly dark, a sparse dim speckle
          if (hq < 0.8 || lum < 0.03) continue;
          g.chars[id] = hq > 0.93 ? 44 : 46; rr2 *= 0.8; gg2 *= 0.8; bb2 *= 0.9;
        }
        else g.chars[id] = GLUT[(clamp(lum, 0, 1) * 1024) | 0];
      }
      g.r[id] = rr2; g.gg[id] = gg2; g.b[id] = bb2; g.owner[id] = style === 1 ? O_GRASS : O_GROUND; g.zbuf[id] = tt;
    }
  }
}
function sky(id, dx, dy, dz) {
  var g = G, l = Math.sqrt(dx * dx + dy * dy + dz * dz), el = dy / l;
  var az = Math.atan2(dx, dz);
  var hq = ih((az * 400) | 0, (el * 400) | 0);
  var glow = Math.exp(-el * 14) * (0.35 + 0.65 * S.cityGlow);
  if (hq < 0.012 + 0.01 * (1 - glow)) {
    var tw = 0.6 + 0.4 * Math.sin(S.t * 3 + hq * 900);
    g.chars[id] = hq < 0.004 ? 42 : 46; g.r[id] = 0.55 * tw; g.gg[id] = 0.6 * tw; g.b[id] = 0.8 * tw; g.owner[id] = O_SKY; g.zbuf[id] = 1e6;
  } else if (glow > 0.12 && hq < glow * 0.5) {
    g.chars[id] = hq < 0.1 ? 58 : 46; g.r[id] = 0.35 * glow; g.gg[id] = 0.14 * glow; g.b[id] = 0.3 * glow; g.owner[id] = O_SKY; g.zbuf[id] = 1e6;
  }
}

function outlineCar() {
  var g = G, W = g.w, H = g.h, o = g.owner;
  for (var y = 1; y < H - 1; y++) for (var x = 1; x < W - 1; x++) {
    var id = y * W + x;
    if (o[id] !== O_CAR) continue;
    var up = o[id - W] !== O_CAR, lf = o[id - 1] !== O_CAR, rt = o[id + 1] !== O_CAR, dn = o[id + W] !== O_CAR;
    if (!(up || lf || rt || dn)) continue;
    g.r[id] = Math.max(g.r[id], 0.2) + 0.25; g.gg[id] = Math.max(g.gg[id], 0.35) + 0.3; g.b[id] = Math.max(g.b[id], 0.7) + 0.35;
  }
}

// =====================================================================================
// Minimap: the generated roads around the car, north up, drawn in ASCII
// =====================================================================================
function minimap() {
  var g = G, s = S, mw = g.mw, mh = g.mh, W = g.w;
  var mx0 = W - mw - 1, my0 = 1;
  var spanX = 330, mpc = spanX / mw, mpr = mpc * g.ch / g.cw;
  var code = g.mcode, cls = g.mcls;
  code.fill(0); cls.fill(0);
  var cx = s.x, cz = s.z;
  gatherEdges(cx, cz, spanX * 0.75);
  for (var k = 0; k < VIS_N; k++) {
    var e = VIS[k];
    var step = Math.min(mpc, mpr) * 0.45;
    for (var a = 0; a <= e.len; a += step) {
      edgeAt(e, a);
      var u = Math.floor(mw / 2 - (_ex - cx) / mpc), v = Math.floor(mh / 2 - (_ez - cz) / mpr);
      if (u < 0 || u >= mw || v < 0 || v >= mh) continue;
      var id = v * mw + u;
      if (cls[id] >= e.cls && code[id]) { if (code[id] !== 43 && lineDirCode(_etx, _etz) !== code[id]) code[id] = 43; continue; }
      cls[id] = e.cls; code[id] = lineDirCode(_etx, _etz);
    }
  }
  // the panel
  for (var r = -1; r <= mh; r++) for (var c = -1; c <= mw; c++) {
    var gx = mx0 + c, gy = my0 + r;
    if (gx < 0 || gx >= W || gy < 0 || gy >= g.h) continue;
    var gi = gy * W + gx;
    g.owner[gi] = O_HUD; g.zbuf[gi] = 0;
    if (r === -1 || r === mh || c === -1 || c === mw) {
      g.chars[gi] = (r === -1 || r === mh) ? ((c === -1 || c === mw) ? 43 : 45) : 124;
      g.r[gi] = 0.16; g.gg[gi] = 0.16; g.b[gi] = 0.22; continue;
    }
    var mi = r * mw + c;
    if (code[mi]) {
      var cl = cls[mi];
      g.chars[gi] = code[mi];
      if (cl === CLS_HIGHWAY) { g.r[gi] = 0.95; g.gg[gi] = 0.7; g.b[gi] = 0.3; }
      else if (cl === CLS_CITY) { g.r[gi] = 0.6; g.gg[gi] = 0.6; g.b[gi] = 0.75; }
      else { g.r[gi] = 0.45; g.gg[gi] = 0.38; g.b[gi] = 0.32; }
    } else {
      var wx = cx - (c + 0.5 - mw / 2) * mpc, wz = cz - (r + 0.5 - mh / 2) * mpr;
      var zn = zoneAtXZ(wx, wz);
      if (zn > 0.56 && ((c + r) & 1)) { g.chars[gi] = 46; g.r[gi] = 0.12; g.gg[gi] = 0.12; g.b[gi] = 0.2; }
      else if (zn <= 0.56 && ih(c + (wx / 40 | 0), r + (wz / 40 | 0)) < 0.08) { g.chars[gi] = 44; g.r[gi] = 0.05; g.gg[gi] = 0.14; g.b[gi] = 0.08; }
      else g.chars[gi] = 0;
    }
  }
  // traffic dots and the car with its heading
  for (var i = 0; i < NAI; i++) {
    if (!s.aOn[i]) continue;
    var au = Math.floor(mw / 2 - (s.aX[i] - cx) / mpc), av = Math.floor(mh / 2 - (s.aZ[i] - cz) / mpr);
    if (au < 0 || au >= mw || av < 0 || av >= mh) continue;
    var ai = (my0 + av) * W + mx0 + au;
    g.chars[ai] = 42; g.r[ai] = 1; g.gg[ai] = 0.25; g.b[ai] = 0.2;
  }
  var hc = mx0 + Math.floor(mw / 2), hr = my0 + Math.floor(mh / 2);
  // north up, +x to the left (as seen when driving north)
  var hx = -Math.sin(s.h), hz = Math.cos(s.h);
  var ang = Math.atan2(hx, hz), oct = ((Math.round(ang / (Math.PI / 4)) % 8) + 8) % 8;

  // octants: 0 up, 1 up-right, 2 right, 3 down-right, 4 down, 5 down-left, 6 left, 7 up-left
  var gi2 = hr * W + hc;
  g.chars[gi2] = ARW[SOCT[oct]]; g.r[gi2] = 1.2; g.gg[gi2] = 1.1; g.b[gi2] = 0.4;
  var so = SOCT[oct];
  var ni = (hr + NOSE_Y[so]) * W + hc + NOSE_X[so];
  if (ni >= 0 && ni < g.w * g.h) { g.chars[ni] = 46; g.r[ni] = 1.0; g.gg[ni] = 0.85; g.b[ni] = 0.3; }
  MM.x0 = mx0; MM.y0 = my0; MM.w = mw; MM.h = mh;
}
var MM = { x0: 0, y0: 0, w: 0, h: 0 };
// screen octants: 0 up, 1 up-right, 2 right, 3 down-right, 4 down, 5 down-left, 6 left, 7 up-left
var ARW = [94, 47, 62, 92, 118, 47, 60, 92];
var NOSE_X = [0, 1, 1, 1, 0, -1, -1, -1], NOSE_Y = [-1, -1, 0, 1, 1, 1, 0, -1];
var SOCT = [0, 1, 2, 3, 4, 5, 6, 7];
function lineDirCode(tx, tz) {
  // map space: +x world goes left, +z world goes up
  var mx = -tx / G.cw * G.ch, my = -tz;   // screen-ish dx, dy (cells are tall)
  var ax = Math.abs(mx), ay = Math.abs(my);
  if (ay > 2 * ax) return C_PIPE;
  if (ax > 2 * ay) return C_DASH;
  return mx * my < 0 ? C_SL : C_BS;
}

// =====================================================================================
// Camera + frame
// =====================================================================================
function camera(dt) {
  var s = S, g = G;
  var asp = g.PW / g.PH, port = clamp((1.15 - asp) / 0.55, 0, 1);
  var speed = Math.hypot(s.vx, s.vz);
  var kh = 1 - Math.exp(-dt / 0.45);
  var dh = s.h - s.camH; dh = Math.atan2(Math.sin(dh), Math.cos(dh));
  if (!s.primed) { s.camH = s.h; s.camX = s.x; s.camZ = s.z; s.primed = true; dh = 0; }
  s.camH += dh * kh;
  var kp = 1 - Math.exp(-dt / 0.12);
  s.camX += (s.x - s.camX) * kp; s.camZ += (s.z - s.camZ) * kp;
  var look = mix(9, 7, port) + speed * 0.18;
  s.camLook += (look - s.camLook) * (1 - Math.exp(-dt / 0.8));
  var fx = Math.sin(s.camH), fz = Math.cos(s.camH);
  var tx = s.camX + fx * s.camLook, tz = s.camZ + fz * s.camLook;
  var d = mix(30, 30, port) + speed * 0.25, pitch = mix(0.68, 0.9, port);
  var side = 0.3;   // 3/4 view: a little off to the side
  var roll = clamp(-s.yawRate * 0.06, -0.08, 0.08);
  s.camRoll += (roll - s.camRoll) * (1 - Math.exp(-dt / 0.3));
  var sh = s.shake * s.shake;
  var jx = sh * 0.25 * Math.sin(s.t * 57), jz = sh * 0.25 * Math.sin(s.t * 71 + 1);
  var spanW = mix(29, 17.5, port);
  FPX = g.PW / spanW * d;
  OX = g.PW / 2; OY = g.PH * mix(0.47, 0.42, port);
  setCamera(tx + jx, 0, tz + jz, s.camH + Math.PI + side - dh * 0.25, pitch, d, s.camRoll);
  focusX = s.x + fx * mix(32, 40, port); focusZ = s.z + fz * mix(32, 40, port);
}

var FONT_K = 0.62;
function initDrive() {
  state.GLYPH_WEIGHT = 0.06;
  var fk = state.isMobile ? FONT_K : 0.54;
  if (state.FONT_SCALE !== fk) { state.FONT_SCALE = fk; resize(); }
  G = buildTables();
  layoutButtons();
  if (!S) S = newSim();
  S.lastT = state.time;
  listen(true);
  window.__nightdrive = function (cmd, arg) {
    if (!S) return null;
    if (cmd === 'goto') {
      var cl = arg === 'city' ? CLS_CITY : arg === 'highway' ? CLS_HIGHWAY : CLS_COUNTRY;
      var i0 = Math.floor(S.x / CHK), j0 = Math.floor(S.z / CHK);
      if (cl === CLS_HIGHWAY) j0 = Math.round(j0 / HW_ROW) * HW_ROW;
      if (cl === CLS_CITY) {
        for (var r = 1; r < 60; r++) { var found = false; for (var a = 0; a < 16 && !found; a++) { var ii = i0 + Math.round(Math.cos(a / 16 * TAU) * r), jj = j0 + Math.round(Math.sin(a / 16 * TAU) * r); if (getNode(ii, jj).city && getNode(ii + 1, jj).city && getNode(ii, jj + 1).city) { i0 = ii; j0 = jj; found = true; } } if (found) break; }
      }
      placeCarAt(S, i0, j0, cl);
    }
    if (cmd === 'input') S.lastInput = state.time;
    return {
      x: +S.x.toFixed(1), z: +S.z.toFixed(1), h: +S.h.toFixed(2), v: +Math.hypot(S.vx, S.vz).toFixed(1), auto: +S.autoK.toFixed(2),
      cls: S.rE ? S.rE.cls : 0, cash: S.cash, near: S.nearMiss, lamps: lampN, lights: nL, chunks: chunkCache.size, builds: chunkBuilds,
      boxes: nB, spheres: nS, traffic: S.aOn.reduce(function (p, v) { return p + v; }, 0), pylons: pyN, cols: G.w, rows: G.h, ms: +frameMs.toFixed(2),
    };
  };
}
function cleanupDrive() {
  state.GLYPH_WEIGHT = 0;
  if (state.FONT_SCALE !== 1) { state.FONT_SCALE = 1; resize(); }
  listen(false);
  G = null; S = null;
}
function text(str, x, y, r, gg, b, a) {
  for (var i = 0; i < str.length; i++) {
    var c = str.charCodeAt(i);
    if (c !== 32 && x + i >= 0 && x + i < G.w && y >= 0 && y < G.h) drawChar(str[i], x + i, y, r, gg, b, a);
  }
}
function box(x0, y0, x1, y1, r, gg, b) {
  for (var x = x0; x <= x1; x++) { text(x === x0 || x === x1 ? '+' : '-', x, y0, r, gg, b, 1); text(x === x0 || x === x1 ? '+' : '-', x, y1, r, gg, b, 1); }
  for (var y = y0 + 1; y < y1; y++) { text('|', x0, y, r, gg, b, 1); text('|', x1, y, r, gg, b, 1); }
}
function clearRect(x0, y0, x1, y1) {
  var g = G;
  for (var y = Math.max(0, y0); y <= Math.min(g.h - 1, y1); y++) for (var x = Math.max(0, x0); x <= Math.min(g.w - 1, x1); x++) g.chars[y * g.w + x] = 0;
}

var frameMs = 0;
function renderDrive() {
  clearCanvas();
  if (!G || !S || G.w !== state.COLS || G.h !== state.ROWS || G.cw !== state.CHAR_W) initDrive();
  var t0 = performance.now();
  var g = G, s = S, W = g.w, H = g.h, n = W * H, i;

  if (pointer.clicked && state.currentMode === MODE) {
    pointer.clicked = false;
    if (state.time - lastTouchT > 0.6 && inButton(pointer.x, pointer.y) === 2) hornQ = 1;
    s.lastInput = state.time;
  }

  var now = state.time;
  if (now < s.lastT) s.lastT = now;
  var dt = Math.min(now - s.lastT, 0.1); s.lastT = now;
  s.acc += dt;
  var steps = 0;
  while (s.acc >= STEP && steps < 4) { simStep(); s.acc -= STEP; steps++; }
  if (s.acc > STEP) s.acc = 0;

  camera(dt);
  for (i = 0; i < W; i++) g.colA[i] = ((i + 0.5) * g.cw - OX) / FPX;
  for (i = 0; i < H; i++) g.rowB[i] = -((i + 0.5) * g.ch - OY) / FPX;
  s.cityGlow = clamp((zoneAtXZ(focusX, focusZ) - 0.45) * 5, 0, 1);

  gatherEdges(focusX, focusZ, 150);
  collectLamps();
  buildLights();

  g.chars.fill(0); g.owner.fill(0); g.zbuf.fill(1e9);
  nG = 0;
  sceneObjects();
  rasterBoxes(true);        // the player's car claims its cells first
  rasterBoxes(false);
  rasterSpheres();
  drawPylons();
  drawLamps();
  groundPass();
  drawParticles();
  vehicleGlows();
  applyGlows();
  outlineCar();
  minimap();
  // keep the HUD corners clean
  clearRect(0, 0, 26, 3);
  clearRect(BTN.hx0 - 1, BTN.by0 - 1, BTN.hx1 + 1, BTN.by1 + 1);
  if (BTN.touch) clearRect(BTN.bx0 - 1, BTN.by0 - 1, BTN.bx1 + 1, BTN.by1 + 1);

  // paint
  var ccs = g.chars;
  for (i = 0; i < n; i++) {
    var c = ccs[i];
    if (!c) continue;
    var rr = g.r[i], gq = g.gg[i], bq = g.b[i];
    var ri = (rr * 1024) | 0, gi = (gq * 1024) | 0, bi = (bq * 1024) | 0;
    if (ri > 2048) ri = 2048; if (gi > 2048) gi = 2048; if (bi > 2048) bi = 2048;
    if (ri < 0) ri = 0; if (gi < 0) gi = 0; if (bi < 0) bi = 0;
    if (ri + gi + bi < 24) continue;
    drawChar(CH[c], i % W, (i / W) | 0, TONE[ri], TONE[gi], TONE[bi], 1);
  }

  // HUD: cash, weapon, a red stat row, buttons
  var mph = Math.round(Math.hypot(s.vx, s.vz) * 2.237);
  text('$' + s.cash, 2, 1, 90, 235, 110, 1);
  text('SHOTGUN', 2, 2, 235, 235, 235, 1);
  text('MPH ' + mph, 2, 3, 235, 60, 60, 1);
  text('NEAR ' + s.nearMiss, 10, 3, 235, 60, 60, 1);
  var zoneName = s.rE ? (s.rE.cls === CLS_HIGHWAY ? 'HIGHWAY' : s.rE.cls === CLS_CITY ? 'CITY' : 'COUNTRY') : '';
  text(zoneName, MM.x0 + MM.w - zoneName.length, MM.y0 + MM.h + 1, 150, 150, 175, 1);
  if (s.autoK > 0.5) {
    var hint = BTN.touch ? 'AUTOPILOT - hold left/right to steer' : 'AUTOPILOT - arrows/WASD to drive, space drift, H horn';
    if (hint.length > W - 4) hint = 'AUTOPILOT';
    text(hint, Math.max(1, ((W - hint.length) / 2) | 0), H - 6, 160, 150, 120, 0.8);
  }
  var hb = s.horn > 0;
  box(BTN.hx0, BTN.by0, BTN.hx1, BTN.by1, hb ? 255 : 120, hb ? 220 : 120, hb ? 120 : 135);
  text('HORN', BTN.hx0 + 3, BTN.by0 + 1, hb ? 255 : 200, hb ? 230 : 200, hb ? 140 : 210, 1);
  if (BTN.touch) {
    var bo = brakeOn && s.autoK < 0.5;
    box(BTN.bx0, BTN.by0, BTN.bx1, BTN.by1, bo ? 255 : 120, bo ? 80 : 120, bo ? 80 : 135);
    text('BRAKE', BTN.bx0 + 3, BTN.by0 + 1, bo ? 255 : 200, bo ? 90 : 200, bo ? 90 : 210, 1);
  }
  if (s.popT > 0) {
    var pt = s.popTxt;
    text(pt, ((W - pt.length) / 2) | 0, Math.max(5, (H * 0.3) | 0), 255, 225, 90, Math.min(1, s.popT * 2));
  }
  frameMs = frameMs * 0.9 + (performance.now() - t0) * 0.1;
}

registerMode(MODE, { init: initDrive, render: renderDrive, cleanup: cleanupDrive });
