import { clearCanvas, drawChar } from '../core/draw.js';
import { pointer } from '../core/pointer.js';
import { registerMode } from '../core/registry.js';
import { state } from '../core/state.js';
import { resize } from '../core/canvas.js';

// silk — a bolt of shot silk hung from a rail, in two layers.
//
// BEHIND: a WebGL2 canvas at device-pixel resolution. A verlet cloth runs on the CPU, its
// particle positions go up as a float texture, and the vertex shader rebuilds a smooth
// bicubic B-spline surface from them (so the mesh you see is 4x finer than the simulation).
// The fragment shader is a two-tone "shot" silk: warp and weft threads are different colours,
// so the cloth changes colour with the viewing angle, with a crossed anisotropic sheen and a
// damask motif that only shows where the light catches it.
//
// IN FRONT: the ASCII grid. The same particles are projected with the same camera and
// splatted into the cells, so glyphs sit exactly on the folds: | / - \ follow the crease
// direction, * + # mark the sheen, and a line of text is woven into the hem.
//
// The overlay canvas is composited over the (opaque) text canvas with mix-blend-mode: screen,
// which is what lets a second GL surface show "behind" the text without touching the engine.
//
// drag: take hold of the cloth (pull hard and it tears off its rings, which reel it back).
// tap: a gust.   mouse move / drag on empty air: brush it with wind.

var MODE = 'silk';
var FONT_K = 0.75, WEIGHT = 0.05;
var CAM_D = 3.2, NEAR = 0.4, FAR = 9;
var SUB_DT = 1 / 120, ITER = 5;
var GRAV = 3.4;
var POP = 1.3;                // a ring lets go when hand-to-ring is this much longer than the cloth between them
var MESH_K = 4;              // rendered mesh is this many times finer than the sim grid

var S = null;                // simulation
var L = null;                // layout (what the sim was built for)
var G = null;                // GL state
var C = null;                // cell buffers
var cam = { c: 1, s: 0, yaw: 0 };
var pal = { a: [1, 0, 0.5], b: [0, 0.8, 0.9] };
var rings = [];              // tap gust rings, in grid space
var streaks = null;
var perf = { msSim: 0, msGL: 0, msText: 0, q: 1, acc: 0, n: 0, last: 0, lock: 0, lockLen: 4, good: 0, fps: 60 };
var ptr = { was: false, px: 0, py: 0, has: false };

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

// ---- layout -----------------------------------------------------------------------------
function layout() {
  var cv = state.canvas;
  var r = cv.getBoundingClientRect();
  var cw = r.width, ch = r.height;
  if (cw < 2 || ch < 2) return null;
  var aspect = cw / ch;
  var top = 1 - 2 * state.NAV_H / ch;          // world y of the first visible row
  var railY = top - 0.13;
  var bottomY = -0.74;
  var Hc = railY - bottomY;
  var span = Math.min(2 * aspect * 0.76, Hc * 1.5);   // rail length the cloth hangs from
  var Wc = span / 0.74;                               // the cloth is wider than the rail: pleats
  var total = cw < 700 ? 2000 : 2400;
  var nx = Math.round(Math.sqrt(total * Wc / Hc));
  nx = clamp(nx, 24, 72);
  var ny = clamp(Math.round(total / nx), 24, 72);
  return { cw: cw, ch: ch, left: r.left, top: r.top, aspect: aspect, railY: railY, Hc: Hc, Wc: Wc, span: span,
    nx: nx, ny: ny, cols: state.COLS, rows: state.ROWS, navH: state.NAV_H, charW: state.CHAR_W };
}

// ---- simulation -------------------------------------------------------------------------
function newSim(l) {
  var nx = l.nx, ny = l.ny, n = nx * ny;
  var s = {
    nx: nx, ny: ny, n: n,
    p: new Float32Array(n * 4), q: new Float32Array(n * 4),    // position, previous position
    inv: new Float32Array(n), nrm: new Float32Array(n * 3),
    sx: new Float32Array(n), sy: new Float32Array(n), zv: new Float32Array(n),
    ca: null, cb: null, cr: null, cs: null, nc: 0,
    pins: [], grab: -1, grabZ: 0, tx: 0, ty: 0, tz: 0,
    t: 0, acc: 0, lastT: state.time, gustZ: 0, gustX: 0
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
  var n = s.n, p = s.p, q = s.q, inv = s.inv, nr = s.nrm, t = s.t;
  var g = GRAV * SUB_DT * SUB_DT, dt2 = SUB_DT * SUB_DT;
  // the wind: a slow breath through the room plus travelling ripples, and whatever the hand added
  var wz0 = 0.95 * Math.sin(t * 0.47) + 0.6 * Math.sin(t * 0.21 + 1.3) + s.gustZ;
  var wx0 = 0.3 * Math.sin(t * 0.33 + 2.0) + s.gustX;
  for (var i = 0; i < n; i++) {
    if (inv[i] === 0) continue;
    var o = i * 4, o3 = i * 3;
    var x = p[o], y = p[o + 1], z = p[o + 2];
    var wz = wz0 + 1.0 * Math.sin(x * 2.3 + y * 1.6 - t * 1.9) + 0.6 * Math.sin(y * 4.1 + t * 2.7 + x);
    var wx = wx0 + 0.4 * Math.sin(y * 2.2 + t * 1.1);
    var nd = (nr[o3] * wx + nr[o3 + 2] * wz) * 1.25 * dt2;
    var vx = (x - q[o]) * 0.992, vy = (y - q[o + 1]) * 0.992, vz = (z - q[o + 2]) * 0.992;
    q[o] = x; q[o + 1] = y; q[o + 2] = z;
    x += vx + nr[o3] * nd; y += vy + nr[o3 + 1] * nd - g; z += vz + nr[o3 + 2] * nd;
    if (y < -1.45) { y = -1.45; x -= vx * 0.5; z -= vz * 0.5; }   // the floor, just out of frame
    if (z > 1.6) z = 1.6; else if (z < -2.2) z = -2.2;
    p[o] = x; p[o + 1] = y; p[o + 2] = z;
  }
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
  for (var k = 0; k < s.pins.length; k++) {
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
    var nx = s.nx, gi = s.grab % nx, gj = (s.grab / nx) | 0, g4 = s.grab * 4;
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

// ---- camera (shared by the shader and the glyph splat) -------------------------------------
function project(s, l) {
  var p = s.p, n = s.n, c = cam.c, sn = cam.s;
  var kx = CAM_D / l.aspect * 0.5 * l.cw / state.CHAR_W, ky = CAM_D * 0.5 * l.ch / state.CHAR_H;
  var ox = 0.5 * l.cw / state.CHAR_W, oy = (0.5 * l.ch - state.NAV_H) / state.CHAR_H;
  for (var i = 0; i < n; i++) {
    var o = i * 4;
    var xr = c * p[o] - sn * p[o + 2], zr = sn * p[o] + c * p[o + 2];
    var zv = CAM_D - zr, iz = 1 / zv;
    s.sx[i] = ox + xr * iz * kx; s.sy[i] = oy - p[o + 1] * iz * ky; s.zv[i] = zv;
  }
}
// pointer (grid coords) at view depth zv -> world
var _w = [0, 0, 0];
function unproject(l, gx, gy, zv) {
  var ndx = (gx * state.CHAR_W / l.cw) * 2 - 1, ndy = 1 - ((gy * state.CHAR_H + state.NAV_H) / l.ch) * 2;
  var xr = ndx * l.aspect * zv / CAM_D, y = ndy * zv / CAM_D, zr = CAM_D - zv;
  _w[0] = cam.c * xr + cam.s * zr; _w[1] = y; _w[2] = -cam.s * xr + cam.c * zr;
  return _w;
}

// ---- colour -------------------------------------------------------------------------------
function hsl(h, s, l, out) {
  h = ((h % 360) + 360) % 360 / 60;
  var c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(h % 2 - 1)), m = l - c / 2;
  var r = 0, g = 0, b = 0;
  if (h < 1) { r = c; g = x; } else if (h < 2) { r = x; g = c; } else if (h < 3) { g = c; b = x; }
  else if (h < 4) { g = x; b = c; } else if (h < 5) { r = x; b = c; } else { r = c; b = x; }
  out[0] = r + m; out[1] = g + m; out[2] = b + m;
}
function palette(t) {
  // warp and weft drift round the wheel at different rates, never quite the same pairing twice
  var h = 318 + t * 7.0;
  hsl(h, 0.90, 0.47, pal.a);
  hsl(h + 78 + 34 * Math.sin(t * 0.11), 0.95, 0.56, pal.b);
}

// ---- GL -----------------------------------------------------------------------------------
var VS = '#version 300 es\n\
precision highp float; precision highp sampler2D;\n\
in vec2 a_uv;\n\
uniform sampler2D u_pos; uniform ivec2 u_n; uniform vec4 u_cam;\n\
out vec3 v_p; out vec3 v_n; out vec3 v_t; out vec2 v_uv;\n\
vec3 P(ivec2 c){ return texelFetch(u_pos, clamp(c, ivec2(0), u_n - 1), 0).xyz; }\n\
void bw(float f, out vec4 w, out vec4 d){\n\
  float f2 = f*f, f3 = f2*f, g = 1.0 - f;\n\
  w = vec4(g*g*g, 3.0*f3 - 6.0*f2 + 4.0, -3.0*f3 + 3.0*f2 + 3.0*f + 1.0, f3) / 6.0;\n\
  d = vec4(-g*g, 3.0*f2 - 4.0*f, -3.0*f2 + 2.0*f + 1.0, f2) * 0.5;\n\
}\n\
void main(){\n\
  vec2 g = a_uv * vec2(u_n - 1);\n\
  ivec2 i = ivec2(floor(g)); vec2 f = g - vec2(i);\n\
  vec4 wu, du, wv, dv; bw(f.x, wu, du); bw(f.y, wv, dv);\n\
  vec3 pos = vec3(0.0), tu = vec3(0.0), tv = vec3(0.0);\n\
  for (int b = 0; b < 4; b++) for (int a = 0; a < 4; a++) {\n\
    vec3 p = P(i + ivec2(a - 1, b - 1));\n\
    pos += wu[a] * wv[b] * p; tu += du[a] * wv[b] * p; tv += wu[a] * dv[b] * p;\n\
  }\n\
  v_p = pos; v_t = tu; v_n = cross(tu, -tv); v_uv = a_uv;\n\
  float xr = u_cam.x * pos.x - u_cam.y * pos.z, zr = u_cam.y * pos.x + u_cam.x * pos.z;\n\
  float zv = u_cam.z - zr;\n\
  float nz = (zv - ' + NEAR.toFixed(2) + ') / ' + (FAR - NEAR).toFixed(2) + ' * 2.0 - 1.0;\n\
  gl_Position = vec4(xr * u_cam.z / u_cam.w, pos.y * u_cam.z, nz * zv, zv);\n\
}';

var FS = '#version 300 es\n\
precision highp float;\n\
in vec3 v_p; in vec3 v_n; in vec3 v_t; in vec2 v_uv;\n\
uniform vec3 u_a, u_b, u_eye; uniform vec2 u_rep; uniform float u_t;\n\
out vec4 o;\n\
float hash(vec2 p){ return fract(sin(dot(p, vec2(41.3, 289.1))) * 43758.5453); }\n\
void main(){\n\
  vec3 N = normalize(v_n), V = normalize(u_eye - v_p);\n\
  float back = 0.0;\n\
  if (dot(N, V) < 0.0) { N = -N; back = 1.0; }\n\
  vec3 T = normalize(v_t - N * dot(N, v_t)), B = cross(N, T);\n\
  // damask: a lattice of lozenges with a bead in each, woven by swapping which thread floats on top\n\
  vec2 q = v_uv * u_rep;\n\
  vec2 c = fract(q) - 0.5; vec2 c2 = fract(q + 0.5) - 0.5;\n\
  float aa = fwidth(q.x) * 1.5 + 0.004;\n\
  float loz = abs(c.x) + abs(c.y) - 0.30;\n\
  float bead = length(c2) - 0.13;\n\
  float leaf = abs(abs(c.x) - abs(c.y)) - 0.035;\n\
  float m = smoothstep(aa, -aa, loz) * smoothstep(-aa, aa, leaf) + smoothstep(aa, -aa, bead);\n\
  m = clamp(m, 0.0, 1.0);\n\
  // the threads themselves, faded out before they can alias\n\
  vec2 th = v_uv * u_rep * 25.0;\n\
  float fade = clamp(1.2 - fwidth(th.x) * 1.4, 0.0, 1.0);\n\
  float weave = sin(th.x * 6.2832) * sin(th.y * 6.2832) * fade;\n\
  float slub = (hash(floor(vec2(q.x * 0.9, th.y * 0.5))) - 0.5) * fade;\n\
  vec3 Td = normalize(mix(T, B, m * 0.55) + N * weave * 0.10);\n\
  vec3 Tc = normalize(mix(B, T, m * 0.55));\n\
  vec3 L1 = normalize(vec3(-0.45, 0.65, 0.75)), L2 = normalize(vec3(0.8, 0.05, 0.45));\n\
  float ndv = max(dot(N, V), 0.0);\n\
  float fr = pow(1.0 - ndv, 1.6);\n\
  vec3 ca = mix(u_a, u_b, back), cb = mix(u_b, u_a, back);\n\
  vec3 base = mix(ca, cb, clamp(fr * 1.5 + m * 0.07 + slub * 0.05, 0.0, 1.0));\n\
  float nl1 = dot(N, L1), nl2 = dot(N, L2);\n\
  float d1 = nl1 * 0.5 + 0.5; d1 *= d1;\n\
  float d2 = nl2 * 0.5 + 0.5;\n\
  vec3 H1 = normalize(L1 + V), H2 = normalize(L2 + V);\n\
  float t1 = dot(Td, H1), t2 = dot(Td, H2), t3 = dot(Tc, H1);\n\
  float s1 = pow(max(1.0 - t1 * t1, 0.0), 34.0) * smoothstep(-0.25, 0.5, nl1);\n\
  float s2 = pow(max(1.0 - t2 * t2, 0.0), 22.0) * smoothstep(-0.25, 0.5, nl2);\n\
  float s3 = pow(max(1.0 - t3 * t3, 0.0), 12.0) * smoothstep(-0.25, 0.5, nl1);\n\
  vec3 col = base * (0.10 + 0.70 * d1 + 0.22 * d2);\n\
  col += (mix(vec3(1.0), cb, 0.35) * s1 * 0.85 + cb * s2 * 0.45 + ca * s3 * 0.22) * (1.0 + 0.5 * weave + slub * 0.3);\n\
  col += base * pow(max(-nl1, 0.0), 1.4) * 0.30;\n\
  col += cb * pow(1.0 - ndv, 4.0) * 0.45;\n\
  col *= mix(1.0, 0.62, back);\n\
  // folds that fall back from the rail sit in each other\'s shade\n\
  col *= 0.72 + 0.28 * smoothstep(-0.22, 0.12, v_p.z);\n\
  col = 1.0 - exp(-col * 1.35);\n\
  col += (hash(gl_FragCoord.xy + u_t) - 0.5) / 255.0;\n\
  o = vec4(col, 1.0);\n\
}';

var BG_VS = '#version 300 es\n\
out vec2 v; void main(){ vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); v = p; gl_Position = vec4(p * 2.0 - 1.0, 0.999, 1.0); }';
var BG_FS = '#version 300 es\n\
precision highp float; in vec2 v; out vec4 o;\n\
uniform vec3 u_a, u_b; uniform float u_t, u_asp;\n\
float hash(vec2 p){ return fract(sin(dot(p, vec2(41.3, 289.1))) * 43758.5453); }\n\
void main(){\n\
  vec2 p = (v - 0.5) * vec2(u_asp, 1.0);\n\
  vec2 c1 = vec2(-0.32 * u_asp + 0.1 * sin(u_t * 0.13), 0.22 + 0.08 * cos(u_t * 0.17));\n\
  vec2 c2 = vec2(0.34 * u_asp + 0.1 * cos(u_t * 0.11), -0.25 + 0.08 * sin(u_t * 0.19));\n\
  float g1 = exp(-dot(p - c1, p - c1) * 3.2), g2 = exp(-dot(p - c2, p - c2) * 2.6);\n\
  // light through tall windows: soft slanted shafts across the back wall\n\
  float sh = 0.5 + 0.5 * sin((p.x + p.y * 0.35) * 9.0 + sin(u_t * 0.07) * 2.0);\n\
  sh = sh * sh * (0.35 + 0.65 * smoothstep(-0.6, 0.5, p.y));\n\
  vec3 col = vec3(0.010, 0.011, 0.020) + u_a * g1 * 0.19 + u_b * g2 * 0.15 + mix(u_a, u_b, v.x) * sh * 0.06;\n\
  col *= 1.0 - 0.55 * dot(p, p) / (0.25 * u_asp * u_asp + 0.25);\n\
  col += (hash(gl_FragCoord.xy + u_t) - 0.5) / 255.0;\n\
  o = vec4(max(col, 0.0), 1.0);\n\
}';

function compile(gl, vs, fs) {
  function sh(type, src) {
    var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { var e = gl.getShaderInfoLog(s); gl.deleteShader(s); throw new Error('silk shader: ' + e); }
    return s;
  }
  var v = sh(gl.VERTEX_SHADER, vs), f = sh(gl.FRAGMENT_SHADER, fs), p = gl.createProgram();
  gl.attachShader(p, v); gl.attachShader(p, f); gl.bindAttribLocation(p, 0, 'a_uv'); gl.linkProgram(p);
  gl.deleteShader(v); gl.deleteShader(f);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('silk link: ' + gl.getProgramInfoLog(p));
  return p;
}
function uni(gl, p, names) { var u = {}; for (var i = 0; i < names.length; i++) u[names[i]] = gl.getUniformLocation(p, names[i]); return u; }

function onLost(e) { e.preventDefault(); if (G) G.lost = true; }

function initGL() {
  disposeGL();
  var cv = document.createElement('canvas');
  cv.setAttribute('data-silk-layer', '1');
  var st = cv.style;
  st.position = 'fixed'; st.left = '0'; st.top = '0'; st.pointerEvents = 'none';
  st.mixBlendMode = 'screen'; st.zIndex = '1'; st.contain = 'none'; st.willChange = 'auto';
  var gl = cv.getContext('webgl2', { alpha: false, antialias: true, depth: true, stencil: false, powerPreference: 'high-performance', preserveDrawingBuffer: false });
  if (!gl) return;
  cv.addEventListener('webglcontextlost', onLost, false);
  try {
    var prog = compile(gl, VS, FS), bg = compile(gl, BG_VS, BG_FS);
  } catch (err) {
    if (typeof console !== 'undefined') console.warn(String(err));
    var lx = gl.getExtension('WEBGL_lose_context'); if (lx) lx.loseContext();
    return;
  }
  G = { cv: cv, gl: gl, prog: prog, bg: bg, lost: false, vao: null, vbo: null, ibo: null, tex: null, count: 0, nx: 0, ny: 0, pw: 0, ph: 0,
    u: uni(gl, prog, ['u_pos', 'u_n', 'u_cam', 'u_a', 'u_b', 'u_eye', 'u_rep', 'u_t']),
    ub: uni(gl, bg, ['u_a', 'u_b', 'u_t', 'u_asp']), bgVao: gl.createVertexArray() };
  document.body.appendChild(cv);
}

function buildMesh(l) {
  var gl = G.gl, nx = l.nx, ny = l.ny;
  if (G.vao) { gl.deleteVertexArray(G.vao); gl.deleteBuffer(G.vbo); gl.deleteBuffer(G.ibo); gl.deleteTexture(G.tex); }
  var mx = (nx - 1) * MESH_K + 1, my = (ny - 1) * MESH_K + 1;
  var uv = new Float32Array(mx * my * 2), k = 0;
  for (var j = 0; j < my; j++) for (var i = 0; i < mx; i++) { uv[k++] = i / (mx - 1); uv[k++] = j / (my - 1); }
  var idx = new Uint32Array((mx - 1) * (my - 1) * 6); k = 0;
  for (j = 0; j < my - 1; j++) for (i = 0; i < mx - 1; i++) {
    var a = j * mx + i, b = a + 1, c = a + mx, d = c + 1;
    idx[k++] = a; idx[k++] = c; idx[k++] = b; idx[k++] = b; idx[k++] = c; idx[k++] = d;
  }
  G.vao = gl.createVertexArray(); gl.bindVertexArray(G.vao);
  G.vbo = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, G.vbo); gl.bufferData(gl.ARRAY_BUFFER, uv, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  G.ibo = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, G.ibo); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
  gl.bindVertexArray(null);
  G.tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, G.tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, nx, ny, 0, gl.RGBA, gl.FLOAT, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  G.count = idx.length; G.nx = nx; G.ny = ny;
}

function disposeGL() {
  if (!G) return;
  var gl = G.gl;
  try {
    if (G.vao) { gl.deleteVertexArray(G.vao); gl.deleteBuffer(G.vbo); gl.deleteBuffer(G.ibo); gl.deleteTexture(G.tex); }
    gl.deleteVertexArray(G.bgVao); gl.deleteProgram(G.prog); gl.deleteProgram(G.bg);
    var lx = gl.getExtension('WEBGL_lose_context'); if (lx) lx.loseContext();
  } catch (e) { /* already gone */ }
  G.cv.removeEventListener('webglcontextlost', onLost, false);
  if (G.cv.parentNode) G.cv.parentNode.removeChild(G.cv);
  G.cv.width = G.cv.height = 1;
  G = null;
}

function drawGL(s, l, t) {
  if (!G || G.lost) return;
  var gl = G.gl, cv = G.cv;
  if (G.nx !== l.nx || G.ny !== l.ny) buildMesh(l);
  var pr = Math.min(state.dpr || 1, 3) * perf.q;
  var pw = Math.max(2, Math.round(l.cw * pr)), ph = Math.max(2, Math.round(l.ch * pr));
  if (pw !== G.pw || ph !== G.ph || G.cssW !== l.cw || G.cssH !== l.ch || G.cssL !== l.left || G.cssT !== l.top) {
    if (pw !== G.pw || ph !== G.ph) { cv.width = pw; cv.height = ph; }
    cv.style.left = l.left + 'px'; cv.style.top = l.top + 'px';
    cv.style.width = l.cw + 'px'; cv.style.height = l.ch + 'px';
    G.pw = pw; G.ph = ph; G.cssW = l.cw; G.cssH = l.ch; G.cssL = l.left; G.cssT = l.top;
  }
  gl.viewport(0, 0, pw, ph);
  gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
  gl.useProgram(G.bg); gl.bindVertexArray(G.bgVao);
  gl.uniform3fv(G.ub.u_a, pal.a); gl.uniform3fv(G.ub.u_b, pal.b); gl.uniform1f(G.ub.u_t, t % 100); gl.uniform1f(G.ub.u_asp, l.aspect);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.clearDepth(1); gl.clear(gl.DEPTH_BUFFER_BIT);
  gl.useProgram(G.prog);
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, G.tex);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, s.nx, s.ny, gl.RGBA, gl.FLOAT, s.p);
  gl.uniform1i(G.u.u_pos, 0); gl.uniform2i(G.u.u_n, s.nx, s.ny);
  gl.uniform4f(G.u.u_cam, cam.c, cam.s, CAM_D, l.aspect);
  gl.uniform3fv(G.u.u_a, pal.a); gl.uniform3fv(G.u.u_b, pal.b);
  gl.uniform3f(G.u.u_eye, cam.s * CAM_D, 0, cam.c * CAM_D);
  gl.uniform2f(G.u.u_rep, l.Wc * 13.0, l.Hc * 13.0); gl.uniform1f(G.u.u_t, t % 100);
  gl.bindVertexArray(G.vao);
  gl.drawElements(gl.TRIANGLES, G.count, gl.UNSIGNED_INT, 0);
  gl.bindVertexArray(null);
}

// Hold 60fps by trading resolution: frame time up -> the 3D layer renders smaller (CSS scales it
// back up); headroom for a while -> it climbs back. Each drop makes the next climb wait longer.
function governor() {
  var now = performance.now();
  var d = perf.last ? now - perf.last : 16.7;
  perf.last = now;
  if (typeof window !== 'undefined' && window.__silkPin) { perf.q = window.__silkPin; return; }   // test harness: fixed scale
  if (d > 1500) return;                     // tab was hidden, not a slow frame
  perf.acc += d; perf.n++;
  if (perf.acc < 400 && perf.n < 24) return;
  var avg = perf.acc / perf.n; perf.acc = 0; perf.n = 0;
  perf.fps = 1000 / avg;
  if (state.time < perf.lock) return;
  if (avg > 20.5 && perf.q > 0.45) {
    perf.q = Math.max(0.45, perf.q * (avg > 60 ? 0.55 : avg > 30 ? 0.72 : 0.86));
    perf.lockLen = Math.min(60, perf.lockLen * 1.8); perf.lock = state.time + 1.2; perf.good = 0; perf.hold = state.time + perf.lockLen;
  } else if (avg < 17.6 && perf.q < 1 && state.time > (perf.hold || 0)) {
    if (++perf.good >= 5) { perf.q = Math.min(1, perf.q * 1.12); perf.good = 0; perf.lock = state.time + 1.2; }
  } else perf.good = 0;
}

// ---- the glyph layer ------------------------------------------------------------------------
function cells(W, H) {
  var n = W * H;
  if (!C || C.n !== n) C = { n: n, w: W, h: H, z: new Float32Array(n), nx: new Float32Array(n), ny: new Float32Array(n), nz: new Float32Array(n), u: new Float32Array(n), v: new Float32Array(n) };
  C.w = W; C.h = H;
  C.z.fill(1e9);
  return C;
}

function splat(s, c) {
  var nx = s.nx, ny = s.ny, W = c.w, H = c.h, sx = s.sx, sy = s.sy, zv = s.zv, nr = s.nrm;
  // enough samples per quad that no covered cell is skipped
  var mid = ((ny >> 1) * nx + (nx >> 1));
  var qx = Math.abs(sx[mid + 1] - sx[mid]), qy = Math.abs(sy[mid + nx] - sy[mid]);
  var sub = clamp(Math.ceil(Math.max(qx, qy) * 1.3), 1, 5), is = 1 / sub;
  for (var j = 0; j < ny - 1; j++) for (var i = 0; i < nx - 1; i++) {
    var a = j * nx + i, b = a + 1, d = a + nx, e = d + 1;
    var ax = sx[a], bx = sx[b], dx = sx[d], ex = sx[e];
    var mnx = Math.min(ax, bx, dx, ex), mxx = Math.max(ax, bx, dx, ex);
    if (mxx < 0 || mnx >= W) continue;
    var ay = sy[a], by = sy[b], dy = sy[d], ey = sy[e];
    if (Math.max(ay, by, dy, ey) < 0 || Math.min(ay, by, dy, ey) >= H) continue;
    var a3 = a * 3, b3 = b * 3, d3 = d * 3, e3 = e * 3;
    for (var m = 0; m < sub; m++) {
      var fv = (m + 0.5) * is, gv = 1 - fv;
      for (var k = 0; k < sub; k++) {
        var fu = (k + 0.5) * is, gu = 1 - fu;
        var w0 = gu * gv, w1 = fu * gv, w2 = gu * fv, w3 = fu * fv;
        var cx = Math.floor(ax * w0 + bx * w1 + dx * w2 + ex * w3), cy = Math.floor(ay * w0 + by * w1 + dy * w2 + ey * w3);
        if (cx < 0 || cy < 0 || cx >= W || cy >= H) continue;
        var z = zv[a] * w0 + zv[b] * w1 + zv[d] * w2 + zv[e] * w3, ci = cy * W + cx;
        if (z >= c.z[ci]) continue;
        c.z[ci] = z;
        c.nx[ci] = nr[a3] * w0 + nr[b3] * w1 + nr[d3] * w2 + nr[e3] * w3;
        c.ny[ci] = nr[a3 + 1] * w0 + nr[b3 + 1] * w1 + nr[d3 + 1] * w2 + nr[e3 + 1] * w3;
        c.nz[ci] = nr[a3 + 2] * w0 + nr[b3 + 2] * w1 + nr[d3 + 2] * w2 + nr[e3 + 2] * w3;
        c.u[ci] = (i + fu) / (nx - 1); c.v[ci] = (j + fv) / (ny - 1);
      }
    }
  }
}

var HEM = 'textflow ~ silk ~ drag to take hold ~ tap for a gust ~ ';
var SHEEN = '+*x#%@';
var FLAT = '.:\'`,;';
var LX = -0.4141, LY = 0.5981, LZ = 0.6901;          // the key light, as in the shader
function hashI(x, y) { var h = (x * 374761393 + y * 668265263) | 0; h = (h ^ (h >> 13)) * 1274126177 | 0; return ((h ^ (h >> 16)) >>> 0) / 4294967296; }

function drawCloth(c, t) {
  var W = c.w, H = c.h, a = pal.a, b = pal.b, x, y, ci;
  var asp = state.CHAR_H / state.CHAR_W;
  // unit normals first: creases are read off how fast they turn from cell to cell
  var minY = H, maxY = -1, minX = W, maxX = -1;
  for (ci = 0; ci < W * H; ci++) {
    if (c.z[ci] > 1e8) continue;
    var m = 1 / (Math.sqrt(c.nx[ci] * c.nx[ci] + c.ny[ci] * c.ny[ci] + c.nz[ci] * c.nz[ci]) + 1e-9);
    c.nx[ci] *= m; c.ny[ci] *= m; c.nz[ci] *= m;
    y = (ci / W) | 0; x = ci - y * W;
    if (y < minY) minY = y; if (y > maxY) maxY = y; if (x < minX) minX = x; if (x > maxX) maxX = x;
  }
  if (maxY < 0) return;
  var hemBand = 1.15 / Math.max(6, maxY - minY + 1);
  var hx = LX, hy = LY, hz = LZ + 1, hm = 1 / Math.sqrt(hx * hx + hy * hy + hz * hz); hx *= hm; hz *= hm;
  for (y = minY; y <= maxY; y++) for (x = minX; x <= maxX; x++) {
    ci = y * W + x;
    if (c.z[ci] > 1e8) continue;
    var nx = c.nx[ci], ny = c.ny[ci], nz = c.nz[ci];
    var back = nz < 0, sg = back ? -1 : 1;
    nx *= sg; ny *= sg; nz *= sg;
    var nl = nx * LX + ny * LY + nz * LZ;
    var dif = nl * 0.5 + 0.5; dif *= dif;
    // sheen where the half vector lies across the threads (same crossed-highlight idea as the shader)
    var tx = nz, tz = -nx, tm = 1 / (Math.sqrt(tx * tx + tz * tz) + 1e-9);
    var th = (tx * hx + tz * hz) * tm;
    var sp = Math.pow(Math.max(0, 1 - th * th), 30) * (nl > 0 ? 1 : 0.3);
    var fr = Math.pow(1 - nz, 1.6) * 1.5; if (fr > 1) fr = 1;
    if (back) fr = 1 - fr;
    var r = a[0] + (b[0] - a[0]) * fr, g = a[1] + (b[1] - a[1]) * fr, bl = a[2] + (b[2] - a[2]) * fr;
    var oL = x === 0 || c.z[ci - 1] > 1e8, oR = x === W - 1 || c.z[ci + 1] > 1e8, oD = y === H - 1 || c.z[ci + W] > 1e8, oU = y === 0 || c.z[ci - W] > 1e8;
    var ch, al, wh;
    var v = c.v[ci];
    if (v > 0.95 - hemBand && v < 0.95 && !back) {
      // the hem: one line of text woven in, travelling slowly along it
      ch = HEM[((x - ((t * 2.2) | 0)) % HEM.length + HEM.length) % HEM.length];
      al = 0.6 + 0.4 * dif; wh = 0.75;
    } else if (oD || oL || oR) {
      ch = oD ? '_' : '|';
      al = 0.5; wh = 0.4;
    } else if (sp > 0.5) {
      ch = SHEEN[Math.min(SHEEN.length - 1, ((sp - 0.5) / 0.5 * SHEEN.length) | 0)];
      if (sp < 0.8 && ((x + y) & 1)) continue;
      al = 0.35 + 0.6 * sp; wh = 0.5 + 0.45 * sp;
    } else {
      // creases: where the normal swings across neighbouring cells, a stroke laid along the fold
      var cxv = 0, cyv = 0;
      if (!oU) {
        var l1 = ci - 1, r1 = ci + 1, u1 = ci - W, d1 = ci + W;
        var ax = (c.nx[r1] - c.nx[l1]) * sg, bx = (c.nz[r1] - c.nz[l1]) * sg, ay = (c.ny[d1] - c.ny[u1]) * sg, by = (c.nz[d1] - c.nz[u1]) * sg;
        var mxd = (c.nx[d1] - c.nx[u1]) * sg;
        cxv = Math.sqrt(ax * ax + bx * bx); cyv = Math.sqrt(ay * ay + by * by + mxd * mxd) / asp;
        // a fold running diagonally shows as the normal's x swinging along both axes
        var diag = ax * mxd;
      }
      var cv = cxv + cyv;
      if (cv > 0.20) {
        ch = cxv > 2.4 * cyv ? '|' : cyv > 2.4 * cxv ? '-' : (diag > 0 ? '/' : '\\');
        if (ch === '|' && cv < 0.34 && (y & 1)) ch = ':';
        al = clamp(0.16 + cv * 0.9, 0, 0.72) * (0.45 + 0.55 * dif); wh = 0.3;
      } else {
        var hv = hashI(x, y);
        if (hv > 0.2) continue;
        ch = FLAT[(hv * 29.9) | 0];
        al = 0.12 + 0.28 * dif; wh = 0.3;
      }
    }
    if (back) al *= 0.6;
    drawChar(ch, x, y, (255 * (r + (1 - r) * wh)) | 0, (255 * (g + (1 - g) * wh)) | 0, (255 * (bl + (1 - bl) * wh)) | 0, al > 1 ? 1 : al);
  }
}

function initStreaks(W, H) {
  var n = clamp(Math.round(W * H / 70), 40, 260);
  streaks = { w: W, h: H, n: n, x: new Float32Array(n), y: new Float32Array(n), life: new Float32Array(n), sp: new Float32Array(n) };
  for (var i = 0; i < n; i++) { streaks.x[i] = Math.random() * W; streaks.y[i] = Math.random() * H; streaks.life[i] = Math.random(); streaks.sp[i] = 0.5 + Math.random(); }
}
function drawAir(c, s, dt, t) {
  var W = c.w, H = c.h;
  if (!streaks || streaks.w !== W || streaks.h !== H) initStreaks(W, H);
  var wx = 0.55 * Math.sin(s.t * 0.33 + 2.0) + s.gustX, wz = 0.95 * Math.sin(s.t * 0.47) + s.gustZ;
  var a = pal.a, b = pal.b;
  for (var i = 0; i < streaks.n; i++) {
    var y = streaks.y[i], x = streaks.x[i];
    var vx = (wx * 9 + 2.5 * Math.sin(y * 0.21 + t * 0.6)) * streaks.sp[i];
    var vy = (0.8 * Math.sin(x * 0.13 + t * 0.5 + i) + wz * 0.5) * streaks.sp[i];
    x += vx * dt; y += vy * dt; streaks.life[i] -= dt * 0.22;
    if (streaks.life[i] <= 0 || x < -1 || x > W || y < -1 || y > H) { x = Math.random() * W; y = Math.random() * H; streaks.life[i] = 1; }
    streaks.x[i] = x; streaks.y[i] = y;
    var cx = x | 0, cy = y | 0;
    if (cx < 0 || cy < 0 || cx >= W || cy >= H - 1 || c.z[cy * W + cx] < 1e8) continue;
    var lf = streaks.life[i], al = Math.sin(lf * Math.PI) * 0.55;
    var sp = Math.abs(vx);
    var ch = sp > 7 ? '~' : sp > 3.5 ? '-' : sp > 1.2 ? '\'' : '.';
    var k = (i % 5) / 4;
    drawChar(ch, cx, cy, (255 * (0.55 + 0.45 * (a[0] + (b[0] - a[0]) * k))) | 0, (255 * (0.55 + 0.45 * (a[1] + (b[1] - a[1]) * k))) | 0, (255 * (0.55 + 0.45 * (a[2] + (b[2] - a[2]) * k))) | 0, al);
    if (sp > 5 && cx - 1 >= 0 && c.z[cy * W + cx - 1] > 1e8) drawChar(vx > 0 ? '-' : '~', cx - (vx > 0 ? 1 : -1), cy, 200, 200, 220, al * 0.45);
  }
}

function drawRail(c, s) {
  var W = c.w, H = c.h, pins = s.pins;
  var first = pins[0], last = pins[pins.length - 1];
  var l = L, kx = CAM_D / l.aspect * 0.5 * l.cw / state.CHAR_W, ox = 0.5 * l.cw / state.CHAR_W;
  function gxOf(x) { return ox + (cam.c * x) / (CAM_D - cam.s * x) * kx; }
  var gy = Math.round((0.5 * l.ch - state.NAV_H) / state.CHAR_H - l.railY * 0.5 * l.ch / state.CHAR_H) - 1;
  if (gy < 0) gy = 0;
  var x0 = Math.round(gxOf(first.x)) - 2, x1 = Math.round(gxOf(last.x)) + 2;
  for (var x = Math.max(0, x0); x <= Math.min(W - 1, x1); x++) drawChar(x === x0 || x === x1 ? 'o' : '=', x, gy, 205, 190, 160, 0.55);
  for (var k = 0; k < pins.length; k++) {
    var pn = pins[k], px = Math.round(gxOf(pn.x));
    if (px < 0 || px >= W) continue;
    var loose = pn.free > 0 || pn.reel;
    drawChar(loose ? 'o' : '@', px, gy, 255, loose ? 150 : 225, loose ? 120 : 170, loose ? 0.9 : 0.85);
    if (pn.reel) {
      // the thread paying back in
      var tx = s.sx[pn.i], ty = s.sy[pn.i], n = Math.max(1, Math.round(Math.abs(ty - gy)));
      for (var q = 1; q < n; q++) {
        var cx = Math.round(px + (tx - px) * q / n), cy = Math.round(gy + (ty - gy) * q / n);
        if (cx >= 0 && cy >= 0 && cx < W && cy < H) drawChar(':', cx, cy, 255, 210, 170, 0.6);
      }
    }
  }
}

function drawRings(c, dt) {
  var W = c.w, H = c.h, asp = state.CHAR_H / state.CHAR_W;
  for (var i = rings.length - 1; i >= 0; i--) {
    var r = rings[i]; r.age += dt;
    if (r.age > 1.1) { rings.splice(i, 1); continue; }
    var rad = 2 + r.age * 26, n = Math.round(rad * 5), al = (1 - r.age / 1.1);
    for (var k = 0; k < n; k++) {
      var a = k / n * 6.2832, ca = Math.cos(a), sa = Math.sin(a);
      var x = Math.round(r.x + ca * rad), y = Math.round(r.y + sa * rad / asp);
      if (x < 0 || y < 0 || x >= W || y >= H) continue;
      var ch = Math.abs(ca) > 0.92 ? (ca > 0 ? ')' : '(') : Math.abs(sa) > 0.92 ? (sa > 0 ? '_' : '^') : (ca * sa > 0 ? '\\' : '/');
      drawChar(ch, x, y, 255, 250, 235, al * 0.85);
    }
  }
}

function label(W, H) {
  var s = state.isMobile ? '[silk] drag:hold tap:gust' : '[silk] drag:take hold  tap:gust  move:brush';
  var x0 = W - s.length - 1;
  for (var i = 0; i < s.length; i++) drawChar(s[i], x0 + i, H - 1, 150, 150, 170, 0.55);
}

// ---- input ----------------------------------------------------------------------------------
function nearest(s, gx, gy, maxPx) {
  var best = -1, bd = maxPx * maxPx, cw = state.CHAR_W, chh = state.CHAR_H;
  for (var i = 0; i < s.n; i++) {
    var dx = (s.sx[i] - gx) * cw, dy = (s.sy[i] - gy) * chh, d = dx * dx + dy * dy;
    if (d < bd) { bd = d; best = i; }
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
  var gx = pointer.gx, gy = pointer.gy;
  var mvx = ptr.has ? (gx - ptr.px) * state.CHAR_W : 0, mvy = ptr.has ? (gy - ptr.py) * state.CHAR_H : 0;
  ptr.px = gx; ptr.py = gy; ptr.has = true;
  var down = active && pointer.down;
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
    var w = unproject(l, gx, gy, s.grabZ);
    s.tx = w[0]; s.ty = w[1]; s.tz = w[2];
  } else {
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
    push(s, gx, gy, 150, -0.02, 0);
    s.gustZ = clamp(s.gustZ - 2.2, -6, 6);
    if (rings.length < 6) rings.push({ x: gx, y: gy, age: 0 });
  }
  ptr.was = down;
}

// ---- lifecycle ------------------------------------------------------------------------------
function build() {
  L = layout();
  if (!L) return;
  S = newSim(L);
  palette(state.time);
  // let it hang and find its folds before anyone sees it
  normals(S);
  for (var i = 0; i < 300; i++) { S.t += SUB_DT; if (i % 4 === 0) normals(S); substep(S, false); }
  S.lastT = state.time;
  streaks = null; rings.length = 0; ptr.has = false; ptr.was = false;
}

function initSilk() {
  state.GLYPH_WEIGHT = WEIGHT;
  if (state.FONT_SCALE !== FONT_K) { state.FONT_SCALE = FONT_K; resize(); }
  perf.q = 1; perf.acc = 0; perf.n = 0; perf.last = 0; perf.lock = 0; perf.lockLen = 4; perf.good = 0; perf.hold = 0;
  initGL();
  build();
  if (typeof window !== 'undefined') {
    window.__silk = function () {
      if (!S) return null;
      var loose = 0; for (var k = 0; k < S.pins.length; k++) if (S.pins[k].free > 0 || S.pins[k].reel) loose++;
      var mst = 0; for (k = 0; k < S.pins.length; k++) { var a0 = S.pins[k].i * 4, b0 = a0 + S.nx * 4, ex = S.p[b0] - S.p[a0], ey = S.p[b0 + 1] - S.p[a0 + 1], ez = S.p[b0 + 2] - S.p[a0 + 2]; mst = Math.max(mst, Math.sqrt(ex * ex + ey * ey + ez * ez) / S.dy); }
      return { stretch: +mst.toFixed(2), gl: !!G && !G.lost, q: +perf.q.toFixed(2), fps: +perf.fps.toFixed(1), ms: [+perf.msSim.toFixed(2), +perf.msGL.toFixed(2), +perf.msText.toFixed(2)], px: G ? [G.pw, G.ph] : null, grab: S.grab, loose: loose,
        pins: S.pins.length, nx: S.nx, ny: S.ny, cols: state.COLS, rows: state.ROWS, layers: document.querySelectorAll('[data-silk-layer]').length };
    };
  }
}

function cleanupSilk() {
  state.GLYPH_WEIGHT = 0;
  if (state.FONT_SCALE !== 1) { state.FONT_SCALE = 1; resize(); }
  disposeGL();
  S = null; L = null; C = null; streaks = null; rings.length = 0;
  if (typeof window !== 'undefined') { try { delete window.__silk; } catch (e) { window.__silk = undefined; } }
}

function renderSilk() {
  clearCanvas();
  var W = state.COLS, H = state.ROWS;
  if (state.currentMode !== MODE) return;
  var j0 = performance.now();
  // the grid, nav or window changed: rehang the cloth for the new frame
  var r = state.canvas.getBoundingClientRect();
  if (!S || !L || L.cols !== W || L.rows !== H || L.navH !== state.NAV_H || Math.abs(L.cw - r.width) > 0.5 || Math.abs(L.ch - r.height) > 0.5) build();
  if (!S) return;
  L.left = r.left; L.top = r.top;
  var t = state.time, dt = clamp(t - S.lastT, 0, 0.1); S.lastT = t;
  governor();
  palette(t);
  cam.yaw = 0.16 * Math.sin(t * 0.17) + 0.05 * Math.sin(t * 0.41);
  cam.c = Math.cos(cam.yaw); cam.s = Math.sin(cam.yaw);
  project(S, L);
  input(S, L, dt);
  stepSim(S, dt);
  project(S, L);
  var j1 = performance.now();
  drawGL(S, L, t);
  var j2 = performance.now();
  var c = cells(W, H);
  splat(S, c);
  drawAir(c, S, dt, t);
  drawRail(c, S);
  drawCloth(c, t);
  drawRings(c, dt);
  label(W, H);
  var j3 = performance.now();
  perf.msSim += ((j1 - j0) - perf.msSim) * 0.05; perf.msGL += ((j2 - j1) - perf.msGL) * 0.05; perf.msText += ((j3 - j2) - perf.msText) * 0.05;
}

registerMode(MODE, { init: initSilk, render: renderSilk, cleanup: cleanupSilk });
