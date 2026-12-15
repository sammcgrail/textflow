import { clearCanvas, drawChar } from '../core/draw.js';
import { pointer } from '../core/pointer.js';
import { registerMode } from '../core/registry.js';
import { state } from '../core/state.js';
import { resize } from '../core/canvas.js';

// lavalamp3d: a real 3D lava lamp behind the text.
//   3D     : its own WebGL2 canvas, laid over the text canvas with mix-blend-mode: screen, so
//            the text canvas's near-black background lets the lamp through and the glyphs sit
//            on top of it. A fragment shader raymarches a smooth-min SDF of wax blobs plus a
//            wax pool on the floor and a thin one on the ceiling: glossy two-light shading, a
//            fresnel rim, a thickness-based subsurface glow, a heater bulb below, liquid that
//            absorbs with depth and glows around the wax.
//   physics: every blob carries a temperature. The heater zone at the bottom warms it, the
//            cap zone at the top cools it, buoyancy follows (T - 0.5) along the lamp's "up",
//            and pool surface tension holds it until it is properly hot (or cold). Blobs
//            cohere, trade heat, merge (volumes add) and split (pinch in two). The liquid has
//            a sloshing mode (a damped pendulum) that tilt and drags excite.
//   text   : each frame the same shader is drawn once more at one pixel per text cell and read
//            back (async, through a PBO): rgb = the lit colour, alpha = wax heat. Glyphs take
//            their colour and density from that, outline the wax with / \ | _ ( ), run
//            isotherm bands through it, and scatter bubbles in the liquid.
//   input  : drag stirs (and sloshes the whole lamp a little); holding still heats the spot;
//            tap the liquid to drop in a blob, tap the wax to move on to the next palette;
//            tilting the phone leans gravity (asked for on the first tap where iOS needs it).
//   speed  : the 3D canvas renders at a fraction of device pixels that follows frame time.

var MODE = 'lavalamp3d';
var MAXB = 24;
var ZD = 0.36;
var FONT_K = 0.8, WEIGHT = 0.06;
var BUOY = 0.95, DRAG = 2.2;

function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
function smooth(a, b, x) { x = clamp((x - a) / (b - a), 0, 1); return x * x * (3 - 2 * x); }

//             wax hot            wax cool           liquid top         liquid bottom      glow
var PALETTES = [
  [[1.00, 0.46, 0.08], [0.86, 0.10, 0.14], [0.09, 0.02, 0.20], [0.30, 0.05, 0.20], [1.00, 0.45, 0.18]],
  [[0.22, 0.95, 0.85], [0.08, 0.34, 0.92], [0.02, 0.03, 0.17], [0.04, 0.14, 0.32], [0.30, 0.80, 1.00]],
  [[1.00, 0.36, 0.66], [0.56, 0.12, 0.78], [0.04, 0.02, 0.16], [0.20, 0.04, 0.30], [1.00, 0.40, 0.80]],
  [[0.86, 1.00, 0.24], [0.12, 0.70, 0.36], [0.00, 0.07, 0.11], [0.03, 0.20, 0.19], [0.70, 1.00, 0.40]],
  [[1.00, 0.80, 0.26], [0.95, 0.28, 0.08], [0.11, 0.03, 0.05], [0.30, 0.08, 0.04], [1.00, 0.62, 0.20]],
  [[0.78, 0.66, 1.00], [0.28, 0.30, 0.92], [0.02, 0.06, 0.14], [0.06, 0.17, 0.28], [0.62, 0.72, 1.00]],
];
var PAL_HOLD = 24, PAL_FADE = 8;

// ---- shaders -----------------------------------------------------------------------
var VS = '#version 300 es\n' +
  'in vec2 aP; uniform vec4 uRect; out vec2 vUv;\n' +
  'void main(){ vUv = uRect.xy + (aP * 0.5 + 0.5) * uRect.zw; gl_Position = vec4(aP, 0.0, 1.0); }';

var FS = '#version 300 es\n' +
  'precision highp float;\n' +
  'in vec2 vUv; out vec4 o;\n' +
  'uniform float uA, uTime, uCell, uSl, KS;\n' +
  'uniform int uN, uSteps;\n' +
  'uniform vec4 uB[' + MAXB + '];\n' +
  'uniform float uT[' + MAXB + '];\n' +
  'uniform vec3 uHotC, uCoolC, uLiqT, uLiqB, uGlow, uCam;\n' +
  'uniform vec4 uTouch;\n' +
  'float smin(float a, float b, float k){ float h = max(k - abs(a - b), 0.0) / k; return min(a, b) - h * h * k * 0.25; }\n' +
  'float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }\n' +
  'float pool(vec3 p){\n' +
  '  float tl = clamp(uSl, -0.6, 0.6) * p.x * 0.35;\n' +
  '  float w = 0.05 * sin(p.x * 3.1 + uTime * 0.31) + 0.035 * sin(p.x * 6.7 - uTime * 0.23 + p.z * 5.0);\n' +
  '  float bot = p.y + 0.93 - w - tl;\n' +
  '  float w2 = 0.04 * sin(p.x * 2.3 - uTime * 0.2) + 0.03 * sin(p.x * 5.9 + uTime * 0.27 + p.z * 4.0);\n' +
  '  float top = 0.99 + w2 - p.y;\n' +
  '  return min(bot, top);\n' +
  '}\n' +
  'float map(vec3 p){\n' +
  '  float d = pool(p);\n' +
  '  for (int i = 0; i < ' + MAXB + '; i++) { if (i >= uN) break; vec4 b = uB[i]; d = smin(d, length(p - b.xyz) - b.w, KS); }\n' +
  '  return d;\n' +
  '}\n' +
  'float heatAt(vec3 p){\n' +
  '  float wb = exp(-11.0 * max(p.y + 0.9, 0.0));\n' +
  '  float wt = exp(-11.0 * max(0.95 - p.y, 0.0));\n' +
  '  float hs = wb, ws = wb + wt;\n' +
  '  for (int i = 0; i < ' + MAXB + '; i++) { if (i >= uN) break; vec4 b = uB[i];\n' +
  '    float w = exp(-13.0 * max(length(p - b.xyz) - b.w, 0.0)); hs += w * uT[i]; ws += w; }\n' +
  '  return hs / max(ws, 1e-4);\n' +
  '}\n' +
  'vec3 liquid(float y){ float h = clamp(y * 0.5 + 0.5, 0.0, 1.0); return mix(uLiqB, uLiqT, pow(h, 0.8)); }\n' +
  'void main(){\n' +
  '  vec2 uv = vUv * 2.0 - 1.0;\n' +
  '  vec3 tg = vec3(uv.x * uA, uv.y, 0.0);\n' +
  '  vec3 ro = vec3(uCam.xy, -uCam.z);\n' +
  '  vec3 rd = normalize(tg - ro);\n' +
  '  float t0 = (-(' + (ZD + 0.34).toFixed(2) + ') - ro.z) / rd.z;\n' +
  '  float t1 = ((' + (ZD + 0.34).toFixed(2) + ') - ro.z) / rd.z;\n' +
  '  float t = t0, d = 1.0, glow = 0.0; bool hit = false;\n' +
  '  for (int i = 0; i < 44; i++) {\n' +
  '    if (i >= uSteps) break;\n' +
  '    d = map(ro + rd * t);\n' +
  '    if (d < 0.004) { hit = true; break; }\n' +
  '    glow += exp(-d * 8.0) * min(d, 0.12);\n' +
  '    t += d * 0.92 + 0.0015;\n' +
  '    if (t > t1) break;\n' +
  '  }\n' +
  '  if (!hit && d < 0.02 && t <= t1) hit = true;\n' +
  // the liquid: gradient, heater bulb below, cap glow above, glass walls, glow round the wax
  '  vec3 col = liquid(uv.y);\n' +
  '  float bulb = exp(-(uv.y + 1.0) * 2.4);\n' +
  '  col += uGlow * (0.34 * bulb + 0.05 * exp(-(1.0 - uv.y) * 4.0));\n' +
  '  float sh = 0.5 + 0.5 * sin(uv.x * uA * 5.0 + sin(uv.y * 3.0 + uTime * 0.25) * 1.3 + uTime * 0.11);\n' +
  '  col += uGlow * 0.05 * sh * (0.4 + bulb);\n' +
  '  col += uGlow * glow * 0.55;\n' +
  '  vec2 td = (tg.xy - uTouch.xy); float tw = uTouch.z * exp(-dot(td, td) / 0.09);\n' +
  '  col += (uGlow + 0.25) * tw * 0.3;\n' +
  '  float heat = 0.0;\n' +
  '  if (hit) {\n' +
  '    vec3 p = ro + rd * t;\n' +
  '    vec2 e = vec2(1.0, -1.0) * 0.006;\n' +
  '    vec3 n = normalize(e.xyy * map(p + e.xyy) + e.yyx * map(p + e.yyx) + e.yxy * map(p + e.yxy) + e.xxx * map(p + e.xxx));\n' +
  '    heat = clamp(heatAt(p) + tw * 0.35, 0.0, 1.0);\n' +
  '    vec3 base = mix(uCoolC, uHotC, smoothstep(0.12, 0.88, heat));\n' +
  '    float below = pow(clamp(-n.y * 0.5 + 0.5, 0.0, 1.0), 1.4) * mix(0.35, 1.15, exp(-(p.y + 1.0) * 0.85));\n' +
  '    vec3 Lk = normalize(vec3(-0.45, 0.62, -0.64));\n' +
  '    float dk = clamp(dot(n, Lk), 0.0, 1.0);\n' +
  '    float thin = clamp(1.0 + map(p - n * 0.13) / 0.13, 0.0, 1.0);\n' +
  '    float nv = clamp(dot(n, -rd), 0.0, 1.0);\n' +
  '    float fres = pow(1.0 - nv, 3.0);\n' +
  '    vec3 w = base * (0.20 + 0.80 * below + 0.34 * dk);\n' +
  '    w += mix(base, uHotC, 0.6) * (0.30 * thin + 0.22 * heat * heat);\n' +
  '    w += mix(liquid(p.y) * 3.0, uGlow, 0.5) * fres * 0.55;\n' +
  '    vec3 hv = normalize(Lk - rd);\n' +
  '    float sp = pow(clamp(dot(n, hv), 0.0, 1.0), 70.0) * 0.95 + pow(clamp(dot(n, hv), 0.0, 1.0), 12.0) * 0.10;\n' +
  '    vec3 h2 = normalize(normalize(vec3(0.55, 0.35, -0.75)) - rd);\n' +
  '    sp += pow(clamp(dot(n, h2), 0.0, 1.0), 40.0) * 0.30;\n' +
  '    vec3 r = reflect(rd, n);\n' +
  '    float win = smoothstep(0.30, 0.42, r.y) * smoothstep(0.80, 0.66, r.y) * smoothstep(-0.62, -0.50, r.x) * smoothstep(-0.12, -0.24, r.x);\n' +
  '    w += vec3(1.0, 0.97, 0.92) * (sp + win * 0.16);\n' +
  '    float fog = 1.0 - exp(-(t - t0) * 0.55);\n' +
  '    col = mix(w, col * 0.9 + liquid(p.y) * 0.3, fog * 0.7);\n' +
  '  }\n' +
  // the glass: darker toward the walls, two soft streaks
  '  float ax = abs(uv.x);\n' +
  '  col *= 1.0 - 0.42 * smoothstep(0.55, 1.0, ax) - 0.12 * smoothstep(0.7, 1.0, abs(uv.y));\n' +
  '  float st = exp(-pow((uv.x + 0.80) / 0.035, 2.0)) * 0.045 + exp(-pow((uv.x - 0.88) / 0.02, 2.0)) * 0.025;\n' +
  '  col += vec3(0.9, 0.95, 1.0) * st * (0.5 + 0.5 * smoothstep(-1.0, 0.4, uv.y));\n' +
  '  col = col / (1.0 + 0.22 * col);\n' +
  '  col = pow(max(col, 0.0), vec3(0.92));\n' +
  '  if (uCell > 0.5) { o = vec4(col, hit ? 0.3 + 0.7 * heat : 0.0); return; }\n' +
  '  col += (hash(gl_FragCoord.xy + fract(uTime)) - 0.5) / 255.0;\n' +
  '  o = vec4(col, 1.0);\n' +
  '}';

// ---- GL layer ----------------------------------------------------------------------
var G = null;      // { cv, gl, prog, u, vao, vbo, fbo, tex, pbo, sync, cols, rows, data, ready, bw, bh }
var S = null;      // sim
var Q = { base: 0, t0: 0, scale: 0.5, sMin: 0.2, sMax: 1, ema: 16.7, frames: 0, last: 0, ceil: 9, ceilUntil: 0, lastDropEma: 0, futile: 0, fps: 60 };
var ubuf = new Float32Array(MAXB * 4), tbuf = new Float32Array(MAXB);
var listening = false, askedTilt = false, tiltLive = false;
var tiltRaw = { x: 0, y: 0 };

function compile(gl, type, src) {
  var s = gl.createShader(type);
  gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { console.warn('[lavalamp3d] shader: ' + gl.getShaderInfoLog(s)); gl.deleteShader(s); return null; }
  return s;
}

function onLost(e) { e.preventDefault(); if (G) G.lost = true; }
function onRestored() { if (G) { var cv = G.cv; G = null; buildGL(cv); } }

function buildGL(reuse) {
  var cv = reuse || document.createElement('canvas');
  if (!reuse) {
    cv.setAttribute('data-mode-overlay', MODE);
    cv.style.cssText = 'position:fixed;left:0;top:0;pointer-events:none;z-index:0;mix-blend-mode:screen;contain:strict;display:block;';
    cv.addEventListener('webglcontextlost', onLost);
    cv.addEventListener('webglcontextrestored', onRestored);
    var parent = state.canvas.parentElement || document.body;
    parent.insertBefore(cv, state.canvas.nextSibling);
  }
  var gl = cv.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance', preserveDrawingBuffer: false });
  if (!gl) { G = { cv: cv, gl: null, dead: true }; return; }
  var vs = compile(gl, gl.VERTEX_SHADER, VS), fs = compile(gl, gl.FRAGMENT_SHADER, FS);
  var prog = gl.createProgram();
  if (!vs || !fs) { G = { cv: cv, gl: gl, dead: true }; return; }
  gl.attachShader(prog, vs); gl.attachShader(prog, fs);
  gl.bindAttribLocation(prog, 0, 'aP');
  gl.linkProgram(prog);
  gl.deleteShader(vs); gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { console.warn('[lavalamp3d] link: ' + gl.getProgramInfoLog(prog)); G = { cv: cv, gl: gl, dead: true }; return; }
  var u = {};
  ['KS', 'uRect', 'uA', 'uTime', 'uCell', 'uSl', 'uN', 'uSteps', 'uB', 'uT', 'uHotC', 'uCoolC', 'uLiqT', 'uLiqB', 'uGlow', 'uCam', 'uTouch'].forEach(function (k) { u[k] = gl.getUniformLocation(prog, k); });
  var vao = gl.createVertexArray(); gl.bindVertexArray(vao);
  var vbo = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST);
  G = { cv: cv, gl: gl, prog: prog, u: u, vao: vao, vbo: vbo, fbo: null, tex: null, ring: [], seq: 0, got: 0, cols: 0, rows: 0, data: null, ready: false, bw: 0, bh: 0, cssW: 0, cssH: 0, lost: false, dead: false };
}

function freeRing() {
  var gl = G.gl, ring = G.ring || [];
  for (var i = 0; i < ring.length; i++) { if (ring[i].sync) gl.deleteSync(ring[i].sync); gl.deleteBuffer(ring[i].pbo); }
  G.ring = [];
  if (G.spbo) { gl.deleteBuffer(G.spbo); G.spbo = null; }
}

function cellTarget(cols, rows) {
  var gl = G.gl;
  freeRing();
  if (G.tex) gl.deleteTexture(G.tex);
  if (G.fbo) gl.deleteFramebuffer(G.fbo);
  G.tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, G.tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, cols, rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  G.fbo = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, G.fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, G.tex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  G.ring = [];
  for (var i = 0; i < 3; i++) {
    var pb = gl.createBuffer(); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pb);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, cols * rows * 4, gl.STREAM_READ);
    G.ring.push({ pbo: pb, sync: null, seq: 0, cool: 0 });
  }
  G.spbo = gl.createBuffer(); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, G.spbo);
  gl.bufferData(gl.PIXEL_PACK_BUFFER, cols * rows * 4, gl.DYNAMIC_COPY);
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null); G.seq = 0; G.got = 0;
  G.cols = cols; G.rows = rows; G.data = new Uint8Array(cols * rows * 4); G.ready = false;
}

function destroyGL() {
  if (!G) return;
  var cv = G.cv, gl = G.gl;
  cv.removeEventListener('webglcontextlost', onLost);
  cv.removeEventListener('webglcontextrestored', onRestored);
  if (gl) {
    try {
      freeRing();
      if (G.tex) gl.deleteTexture(G.tex);
      if (G.fbo) gl.deleteFramebuffer(G.fbo);
      if (G.vbo) gl.deleteBuffer(G.vbo);
      if (G.vao) gl.deleteVertexArray(G.vao);
      if (G.prog) gl.deleteProgram(G.prog);
      var ext = gl.getExtension('WEBGL_lose_context');
      if (ext) ext.loseContext();
    } catch (err) { /* context already gone */ }
  }
  cv.width = 1; cv.height = 1;
  if (cv.parentElement) cv.parentElement.removeChild(cv);
  G = null;
}

// ---- the sim -----------------------------------------------------------------------
function newBlob(A, rs, x, y, r, T) {
  return {
    x: x, y: y, z: (Math.random() - 0.5) * ZD, vx: 0, vy: 0, vz: 0,
    r: r, rr: r, life: 1, dying: false, T: T,
    k: 0.75 + Math.random() * 0.6, ph: Math.random() * 6.283, w1: 0.13 + Math.random() * 0.2, w2: 0.1 + Math.random() * 0.17,
    age: 0,
  };
}

function newSim(A) {
  var rs = clamp(0.47 + 0.4 * A, 0.62, 1.15);
  var n0 = Math.round(clamp(10 + A * 4.5, 11, 18));
  var s = {
    A: A, rs: rs, n0: n0, nMin: n0 - 3, nMax: Math.min(MAXB - 1, n0 + 5), blobs: [], t: 0,
    flowX: 0, flowY: 0, sl: 0, tilt: { x: 0, y: 0 }, lastTiltX: 0,
    stir: { on: false, x: 0, y: 0, vx: 0, vy: 0, heat: 0, glow: 0 },
    pal: Math.floor(Math.random() * PALETTES.length), palTarget: 0, palRate: 1 / PAL_FADE, palHold: PAL_HOLD * 0.6,
    bubbles: [], lastT: state.time, cam: { x: 0, y: 0 },
  };
  s.palTarget = s.pal;
  for (var i = 0; i < n0; i++) {
    var up = Math.random() < 0.5;
    s.blobs.push(newBlob(A, rs, (Math.random() * 2 - 1) * A * 0.8, Math.random() * 1.8 - 0.9, (0.115 + Math.random() * 0.085) * rs, up ? 0.78 + Math.random() * 0.2 : 0.08 + Math.random() * 0.25));
  }
  return s;
}

function step(dt) {
  var s = S, A = s.A, bl = s.blobs, n = bl.length, i, j, b, c;
  s.t += dt;
  // the lamp's up, and the liquid's sloshing mode (a damped pendulum driven by tilt and drags)
  var th = s.tilt.x * 0.6;
  var ux = Math.sin(th), uy = Math.cos(th);
  s.flowX += (s.tilt.x - s.lastTiltX) * 0.9; s.lastTiltX = s.tilt.x;
  s.flowX += (-5.5 * s.sl - 1.15 * s.flowX) * dt; s.sl += s.flowX * dt;
  s.flowY -= 1.6 * s.flowY * dt;
  s.flowX = clamp(s.flowX, -0.9, 0.9); s.sl = clamp(s.sl, -0.6, 0.6);
  var st = s.stir, fs = 1 - Math.exp(-8 * dt), fd = 1 - Math.exp(-DRAG * dt);
  if (st.on) {
    s.flowX += st.vx * 0.55 * dt; s.flowY += st.vy * 0.3 * dt;
  }
  for (i = 0; i < n; i++) {
    b = bl[i]; b.age += dt;
    var hz = smooth(-0.42, -0.9, b.y), cz = smooth(0.42, 0.9, b.y);
    var kk = 0.42 * b.k * clamp(0.17 / (b.rr + 0.04), 0.6, 1.5);
    b.T += ((1.08 - b.T) * hz + (-0.08 - b.T) * cz) * kk * dt;
    b.T += (b.T > 0.5 ? 1 : -1) * 0.03 * (1 - hz) * (1 - cz) * dt;   // nothing hangs neutral in mid-lamp for long
    var buoy = (b.T - 0.5) * BUOY;
    // surface tension of the two pools: it lets go only when the blob is properly hot / cold
    buoy += (cz - hz) * 0.24 * BUOY;
    var ax = ux * buoy, ay = uy * buoy, az = -b.z * 0.3;
    ax += -b.x / A * (b.T - 0.5) * 0.09;                     // convection roll: up the middle, down the walls
    ax += 0.045 * Math.sin(s.t * b.w1 + b.ph);
    az += 0.035 * Math.cos(s.t * b.w2 + b.ph * 1.7) + s.tilt.y * 0.12 * (b.T - 0.5);
    b.vx += ax * dt; b.vy += ay * dt; b.vz += az * dt;
    b.vx += (s.flowX * (1 - 0.5 * Math.abs(b.y)) - b.vx) * fd; b.vy += (s.flowY - b.vy) * fd; b.vz -= b.vz * fd;
    if (st.on) {
      var dx = b.x - st.x, dy = b.y - st.y, w = Math.exp(-(dx * dx + dy * dy) / 0.11);
      b.vx += (st.vx * 0.8 - b.vx) * w * fs; b.vy += (st.vy * 0.8 - b.vy) * w * fs;
      b.T = Math.min(1.15, b.T + w * st.heat * 0.9 * dt);
    }
  }
  // blob on blob: cohesion, a soft core, heat exchange, the odd merge
  var merged = false;
  for (i = 0; i < n; i++) {
    b = bl[i];
    for (j = i + 1; j < n; j++) {
      c = bl[j];
      var ex = b.x - c.x, ey = b.y - c.y, ez = b.z - c.z, R = b.rr + c.rr;
      var d2 = ex * ex + ey * ey + ez * ez;
      if (d2 > R * R * 1.69) continue;
      var d = Math.sqrt(d2) + 1e-5, uo = d / R, F;
      if (uo < 0.6) F = (0.6 - uo) * 2.6; else F = -0.13 * Math.sin(Math.PI * (uo - 0.6) / 0.7);
      var mb = b.rr * b.rr * b.rr, mc = c.rr * c.rr * c.rr, mt = mb + mc + 1e-6;
      var fx = ex / d * F * dt, fy = ey / d * F * dt, fz = ez / d * F * dt;
      b.vx += fx * mc / mt; b.vy += fy * mc / mt; b.vz += fz * mc / mt;
      c.vx -= fx * mb / mt; c.vy -= fy * mb / mt; c.vz -= fz * mb / mt;
      if (uo < 1.1) { var q = (c.T - b.T) * 0.12 * dt; b.T += q * mc / mt; c.T -= q * mb / mt; }
      if (!merged && uo < 0.68 && n > s.nMin && !b.dying && !c.dying && b.life >= 1 && c.life >= 1 && Math.random() < 0.16 * dt) {
        var nr = Math.cbrt(b.r * b.r * b.r + c.r * c.r * c.r);
        if (nr <= 0.27 * s.rs) {
          var wb = mb / mt, wc = mc / mt;
          b.x = b.x * wb + c.x * wc; b.y = b.y * wb + c.y * wc; b.z = b.z * wb + c.z * wc;
          b.vx = b.vx * wb + c.vx * wc; b.vy = b.vy * wb + c.vy * wc; b.vz = b.vz * wb + c.vz * wc;
          b.T = b.T * wb + c.T * wc; b.r = nr;
          bl.splice(j, 1); n--; j--; merged = true;
        }
      }
    }
  }
  // split: a big warm blob in open liquid pinches in two
  if (n < s.nMax - 1) {
    for (i = 0; i < n; i++) {
      b = bl[i];
      if (b.dying || b.life < 1 || b.r < 0.15 * s.rs || Math.abs(b.y) > 0.62) continue;
      var rate = (n < s.n0 ? 0.11 : 0.03) * (b.r > 0.22 * s.rs ? 2.5 : 1);
      if (Math.random() < rate * dt) {
        var r2 = b.r * 0.794, a = (Math.random() - 0.5) * 1.2, ox = Math.sin(a) * r2 * 0.4, oy = Math.cos(a) * r2 * 0.4;
        var nb = newBlob(A, s.rs, b.x - ox, b.y - oy, r2, b.T - 0.13);
        nb.z = b.z; nb.vx = b.vx - 0.02 * Math.sin(a); nb.vy = b.vy - 0.03; nb.vz = b.vz; nb.rr = r2;
        b.x += ox; b.y += oy; b.r = r2; b.rr = Math.min(b.rr, r2 * 1.05); b.T += 0.13; b.vy += 0.03;
        bl.push(nb); n++;
        break;
      }
    }
  }
  for (i = n - 1; i >= 0; i--) {
    b = bl[i];
    if (b.dying) { b.life -= dt * 0.7; if (b.life <= 0.03) { bl.splice(i, 1); continue; } }
    else if (b.life < 1) b.life = Math.min(1, b.life + dt * 1.4);
    var tr = b.r * (b.life * b.life * (3 - 2 * b.life));
    b.rr += (tr - b.rr) * (1 - Math.exp(-3 * dt));
    b.x += b.vx * dt; b.y += b.vy * dt; b.z += b.vz * dt;
    var xl = A - b.rr * 0.75, yl = 0.97 - b.rr * 0.45, zl = ZD - b.rr * 0.4;
    if (b.x > xl) b.vx -= (b.x - xl) * 9 * dt; else if (b.x < -xl) b.vx -= (b.x + xl) * 9 * dt;
    if (b.y > yl) b.vy -= (b.y - yl) * 9 * dt; else if (b.y < -yl) b.vy -= (b.y + yl) * 9 * dt;
    b.x = clamp(b.x, -A + b.rr * 0.2, A - b.rr * 0.2); b.y = clamp(b.y, -1.02, 1.02); b.z = clamp(b.z, -zl, zl);
  }
}

function dropBlob(x, y) {
  var s = S, bl = s.blobs;
  var live = 0, oldest = null;
  for (var i = 0; i < bl.length; i++) if (!bl[i].dying) { live++; if (!oldest || bl[i].age > oldest.age) oldest = bl[i]; }
  if (bl.length >= MAXB - 1) return false;
  if (live >= s.nMax && oldest) oldest.dying = true;
  var b = newBlob(s.A, s.rs, clamp(x, -s.A * 0.92, s.A * 0.92), clamp(y, -0.85, 0.85), (0.13 + Math.random() * 0.05) * s.rs, y < 0 ? 0.95 : 0.05);
  b.z = -0.1; b.life = 0.05; b.rr = 0.02; b.vy = y < 0 ? 0.08 : -0.08;
  bl.push(b);
  return true;
}

function nextPalette() { S.palTarget = Math.round(S.palTarget) + 1; S.palRate = 1 / 1.4; S.palHold = PAL_HOLD; }

var PC = [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]];
function palette(dt) {
  var s = S;
  s.palHold -= dt;
  if (s.palHold <= 0 && s.pal >= s.palTarget) { s.palTarget = Math.round(s.palTarget) + 1; s.palRate = 1 / PAL_FADE; s.palHold = PAL_HOLD + PAL_FADE; }
  if (s.pal < s.palTarget) s.pal = Math.min(s.palTarget, s.pal + s.palRate * dt);
  var i0 = Math.floor(s.pal), f = s.pal - i0, n = PALETTES.length;
  f = f * f * (3 - 2 * f);
  var a = PALETTES[i0 % n], b = PALETTES[(i0 + 1) % n];
  for (var k = 0; k < 5; k++) for (var c = 0; c < 3; c++) PC[k][c] = a[k][c] + (b[k][c] - a[k][c]) * f;
}

// ---- input -------------------------------------------------------------------------
function onOrient(e) {
  if (e.gamma == null || e.beta == null) return;
  var g = e.gamma, b = e.beta, ang = (screen.orientation && screen.orientation.angle) || 0;
  var lx = g, ly = b;
  if (ang === 90) { lx = b; ly = -g; } else if (ang === 270 || ang === -90) { lx = -b; ly = g; }
  tiltRaw.x = clamp(lx / 38, -1, 1); tiltRaw.y = clamp((ly - 45) / 45, -1, 1);
  tiltLive = true;
}
function onFirstGesture() {
  if (askedTilt) return;
  askedTilt = true;
  var D = window.DeviceOrientationEvent;
  if (D && typeof D.requestPermission === 'function') {
    D.requestPermission().then(function (r) { if (r === 'granted' && listening) window.addEventListener('deviceorientation', onOrient); }).catch(function () {});
  }
}
function listen(on) {
  if (on === listening) return;
  listening = on;
  var cv = state.canvas, f = on ? 'addEventListener' : 'removeEventListener';
  if (cv) { cv[f]('touchend', onFirstGesture); cv[f]('mouseup', onFirstGesture); }
  var D = window.DeviceOrientationEvent;
  if (on) { if (D && typeof D.requestPermission !== 'function') window.addEventListener('deviceorientation', onOrient); }
  else { window.removeEventListener('deviceorientation', onOrient); tiltLive = false; tiltRaw.x = 0; tiltRaw.y = 0; }
}

// ---- lifecycle ---------------------------------------------------------------------
function tankAspect() {
  var w = state.COLS * state.CHAR_W, h = state.ROWS * state.CHAR_H;
  return clamp(w / Math.max(1, h), 0.3, 2.6);
}

function initLavalamp3d() {
  state.GLYPH_WEIGHT = WEIGHT;
  if (state.FONT_SCALE !== FONT_K) { state.FONT_SCALE = FONT_K; resize(); }
  if (!G) buildGL(null);
  var A = tankAspect();
  if (!S || Math.abs(S.A - A) > 0.02) {
    S = newSim(A);
    for (var i = 0; i < 420; i++) step(1 / 30);
  }
  S.lastT = state.time; S.gridW = state.COLS; S.gridH = state.ROWS; S.cw = state.CHAR_W;
  S.bubbles = [];
  var nb = Math.round(clamp(state.COLS * state.ROWS / 150, 24, 90));
  for (var k = 0; k < nb; k++) S.bubbles.push({ x: Math.random() * state.COLS, y: Math.random() * state.ROWS, v: 1.5 + Math.random() * 4, ph: Math.random() * 6.283, s: Math.random() });
  Q.frames = 0; Q.last = 0; Q.t0 = 0; Q.ema = 16.7; Q.futile = 0; Q.ceil = 9; Q.ceilUntil = 0; Q.scale = 0;
  listen(true);
  window.__lavalamp3d = function () {
    return S && { blobs: S.blobs.length, pal: +S.pal.toFixed(2), scale: +Q.scale.toFixed(3), ms: +Q.ema.toFixed(1), bw: G && G.bw, bh: G && G.bh, gl: !!(G && G.gl && !G.dead), ready: !!(G && G.ready), sl: +S.sl.toFixed(3), tilt: tiltLive, cols: state.COLS, rows: state.ROWS };
  };
}

function cleanupLavalamp3d() {
  listen(false);
  destroyGL();
  S = null;
  state.GLYPH_WEIGHT = 0;
  if (state.FONT_SCALE !== 1) { state.FONT_SCALE = 1; resize(); }
  try { delete window.__lavalamp3d; } catch (e) { window.__lavalamp3d = undefined; }
}

// frame-time governor for the 3D canvas's resolution
function govern() {
  var now = performance.now();
  if (Q.last) {
    var ms = now - Q.last;
    if (ms < 1500) { Q.ema += (ms - Q.ema) * (ms > 60 ? 0.3 : 0.08); Q.frames++; }
  }
  Q.last = now;
  var sec = now / 1000;
  if (!Q.t0) Q.t0 = sec;
  if (Q.frames < 40 && !(Q.frames >= 6 && sec - Q.t0 > 1.2)) return;
  Q.frames = 0; Q.t0 = sec;
  if (Q.ema > 20.5 && Q.scale > Q.sMin) {
    if (Q.lastDropEma && Q.ema > Q.lastDropEma * 0.94) Q.futile++; else Q.futile = 0;
    if (Q.futile === 0) Q.base = Q.scale;
    if (Q.futile >= 2) {                      // not the 3D layer's fault (a capped or CPU-bound frame): put it back
      if (Q.base > Q.scale) { Q.scale = Q.base; Q.ceilUntil = 1e12; Q.ceil = Q.base; }
      return;
    }
    Q.lastDropEma = Q.ema;
    Q.ceil = Q.scale; Q.ceilUntil = sec + 90;
    Q.scale = Math.max(Q.sMin, Q.scale * clamp(Math.sqrt(17 / Q.ema) * 0.96, 0.5, 0.86));
  } else if (Q.ema < 17.6 && Q.scale < Q.sMax) {
    var up = Math.min(Q.sMax, Q.scale * 1.1);
    if (sec > Q.ceilUntil || up < Q.ceil * 0.97) { Q.scale = up; Q.lastDropEma = 0; Q.futile = 0; }
  }
}

function layout() {
  var cv = G.cv, r = state.canvas.getBoundingClientRect();
  var dpr = window.devicePixelRatio || 1;
  if (G.cssW !== r.width || G.cssH !== r.height || G.cssL !== r.left || G.cssT !== r.top) {
    G.cssW = r.width; G.cssH = r.height; G.cssL = r.left; G.cssT = r.top;
    cv.style.left = r.left + 'px'; cv.style.top = r.top + 'px'; cv.style.width = r.width + 'px'; cv.style.height = r.height + 'px';
    Q.scale = 0;
  }
  var dev = r.width * dpr * r.height * dpr;
  if (!Q.scale) {
    Q.sMax = Math.min(1, Math.sqrt(2.6e6 / dev));
    Q.sMin = Math.min(Q.sMax, 0.7 / dpr, Math.sqrt(1.6e5 / dev));
    Q.scale = clamp(Math.sqrt((state.isMobile ? 7.5e5 : 1.0e6) / dev), Q.sMin, Q.sMax);
  }
  var bw = Math.max(16, Math.round(r.width * dpr * Q.scale)), bh = Math.max(16, Math.round(r.height * dpr * Q.scale));
  if (bw !== G.bw || bh !== G.bh) { cv.width = bw; cv.height = bh; G.bw = bw; G.bh = bh; }
  if (cv.style.display === 'none') cv.style.display = 'block';
}

function setUniforms(cell) {
  var gl = G.gl, u = G.u, s = S, bl = s.blobs, n = Math.min(MAXB, bl.length), i;
  for (i = 0; i < n; i++) {
    var b = bl[i];
    ubuf[i * 4] = b.x; ubuf[i * 4 + 1] = b.y; ubuf[i * 4 + 2] = b.z; ubuf[i * 4 + 3] = b.rr; tbuf[i] = b.T;
  }
  gl.uniform1f(u.uA, s.A); gl.uniform1f(u.uTime, s.t); gl.uniform1f(u.uSl, s.sl * 2.2); gl.uniform1f(u.KS, 0.03 + 0.15 * s.rs);
  gl.uniform1i(u.uN, n); gl.uniform1i(u.uSteps, state.isMobile ? 30 : 40);
  gl.uniform4fv(u.uB, ubuf); gl.uniform1fv(u.uT, tbuf);
  gl.uniform3fv(u.uHotC, PC[0]); gl.uniform3fv(u.uCoolC, PC[1]); gl.uniform3fv(u.uLiqT, PC[2]); gl.uniform3fv(u.uLiqB, PC[3]); gl.uniform3fv(u.uGlow, PC[4]);
  gl.uniform3f(u.uCam, s.cam.x, s.cam.y, 4.2);
  gl.uniform4f(u.uTouch, s.stir.x, s.stir.y, s.stir.glow, 0);
}

function draw3D() {
  var gl = G.gl, u = G.u;
  var cols = state.COLS, rows = state.ROWS;
  if (cols < 2 || rows < 2) return;
  if (G.cols !== cols || G.rows !== rows) cellTarget(cols, rows);
  gl.useProgram(G.prog); gl.bindVertexArray(G.vao);
  setUniforms();
  // collect whichever cell reads the GPU has finished (three PBOs in rotation, so one can be
  // issued every frame and none is rewritten in the frame it was read)
  var ring = G.ring, k, slot, free = null;
  for (k = 0; k < ring.length; k++) {
    slot = ring[k];
    if (slot.cool > 0) slot.cool--;
    if (!slot.sync) { if (!free && slot.cool === 0) free = slot; continue; }
    var st = gl.clientWaitSync(slot.sync, 0, 0);
    if (st === gl.ALREADY_SIGNALED || st === gl.CONDITION_SATISFIED) {
      if (slot.seq > G.got) {
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, G.data);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        G.got = slot.seq; G.ready = true;
      }
      gl.deleteSync(slot.sync); slot.sync = null; slot.cool = 0;
    } else if (st === gl.WAIT_FAILED) { gl.deleteSync(slot.sync); slot.sync = null; slot.cool = 0; }
  }
  // the text grid's rectangle inside the canvas, in uv with y up
  var cw = G.cssW, ch = G.cssH;
  var rx = 0, rw = cols * state.CHAR_W / cw, rh = rows * state.CHAR_H / ch, ry = 1 - (state.NAV_H / ch) - rh;
  // A slow frame (software GL, a recorder stepping frames) queues several frames in the GPU
  // process, and an async read then shows the wax where it was a few frames ago. There the
  // stall of a blocking read costs nothing, so read this frame's cells directly.
  var direct = Q.ema > 70 || !!window.__lavalamp3dSync;
  if (direct) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, G.fbo);
    gl.viewport(0, 0, cols, rows);
    gl.uniform1f(u.uCell, 1); gl.uniform4f(u.uRect, 0, 0, 1, 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, G.spbo);
    gl.readPixels(0, 0, cols, rows, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, G.data);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    G.got = ++G.seq; G.ready = true;
  } else if (free) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, G.fbo);
    gl.viewport(0, 0, cols, rows);
    gl.uniform1f(u.uCell, 1); gl.uniform4f(u.uRect, 0, 0, 1, 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (free) {
      // orphan the store first: Chrome keeps a shadow copy per fenced write and complains
      // (and drops to a stalling read) if the same store is written again
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, free.pbo);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, cols * rows * 4, gl.STREAM_READ);
      gl.readPixels(0, 0, cols, rows, gl.RGBA, gl.UNSIGNED_BYTE, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      free.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0); free.seq = ++G.seq;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }
  // the lamp itself. uv 0..1 over the text grid maps to the tank, so extend it to the whole canvas
  gl.viewport(0, 0, G.bw, G.bh);
  gl.uniform1f(u.uCell, 0);
  gl.uniform4f(u.uRect, -rx / rw, -ry / rh, 1 / rw, 1 / rh);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.flush();
}

// ---- the text ----------------------------------------------------------------------
var RAMP_W = ':;~+=oxea*%#&8@$';
var RAMP_L = ".'.,.:;";
var MASK = null;
function text(str, x, y, r, g, b, a) {
  for (var i = 0; i < str.length; i++) if (str.charCodeAt(i) !== 32 && x + i >= 0 && x + i < state.COLS) drawChar(str[i], x + i, y, r, g, b, a);
}

function renderLavalamp3d() {
  clearCanvas();
  if (!S || !G || S.gridW !== state.COLS || S.gridH !== state.ROWS || S.cw !== state.CHAR_W) initLavalamp3d();
  var W = state.COLS, H = state.ROWS, s = S, i, x, y;
  var active = state.currentMode === MODE;
  var dt = clamp(state.time - s.lastT, 0, 0.05); s.lastT = state.time;
  if (dt <= 0) dt = 1 / 60;

  // input: pointer in tank units (x: -A..A, y: -1..1 up)
  var px = (pointer.gx / W * 2 - 1) * s.A, py = 1 - pointer.gy / H * 2;
  var st = s.stir;
  if (pointer.clicked && active) {
    pointer.clicked = false;
    var cx = clamp(pointer.gx | 0, 0, W - 1), cy = clamp(pointer.gy | 0, 0, H - 1);
    var wax = G.ready && G.data && G.cols === W && G.data[((H - 1 - cy) * W + cx) * 4 + 3] > 40;
    if (wax || !dropBlob(px, py)) nextPalette();
    st.glow = 1;
  } else if (pointer.down && active) {
    if (!st.on) { st.on = true; st.x = px; st.y = py; st.vx = 0; st.vy = 0; st.heat = 0; }
    var vx = clamp((px - st.x) / dt, -3, 3), vy = clamp((py - st.y) / dt, -3, 3);
    var kf = 1 - Math.exp(-12 * dt);
    st.vx += (vx - st.vx) * kf; st.vy += (vy - st.vy) * kf;
    st.x = px; st.y = py;
    var sp = Math.hypot(st.vx, st.vy);
    st.heat += ((sp < 0.25 ? 1 : 0.35) - st.heat) * (1 - Math.exp(-3 * dt));
    st.glow += (1 - st.glow) * (1 - Math.exp(-6 * dt));
  } else {
    st.on = false; st.heat = 0;
  }
  if (!st.on) st.glow *= Math.exp(-2.2 * dt);

  // tilt: the phone if it reports one, otherwise nothing (drags slosh through the flow)
  var kt = 1 - Math.exp(-4 * dt);
  s.tilt.x += ((tiltLive ? tiltRaw.x : 0) - s.tilt.x) * kt;
  s.tilt.y += ((tiltLive ? tiltRaw.y : 0) - s.tilt.y) * kt;
  var camX = tiltLive ? s.tilt.x * 0.55 : (state.isMobile ? 0 : clamp(px / s.A, -1, 1) * 0.16) + s.sl * 0.5;
  var camY = tiltLive ? -s.tilt.y * 0.3 : (state.isMobile ? 0 : clamp(py, -1, 1) * 0.1);
  s.cam.x += (camX - s.cam.x) * (1 - Math.exp(-2.5 * dt)); s.cam.y += (camY - s.cam.y) * (1 - Math.exp(-2.5 * dt));

  if (!window.__lavalamp3dFreeze) step(dt);   // test hook: hold the wax still
  palette(dt);

  var ok = G.gl && !G.dead && !G.lost;
  if (ok) {
    govern();
    if (window.__lavalamp3dScale) Q.scale = clamp(+window.__lavalamp3dScale, 0.05, 1);   // test hook: pin the 3D resolution
    layout(); draw3D();
  }

  var label = W > 110 ? '[lavalamp3d] drag:stir hold:heat tap liquid:blob tap wax:palette tilt:slosh' : W > 60 ? 'drag:stir hold:heat tap:blob/palette tilt:slosh' : 'drag:stir tap:blob';
  var data = ok && G.ready && G.cols === W && G.rows === H ? G.data : null;
  var t = s.t;
  if (data) {
    if (!MASK || MASK.length !== W * H) MASK = new Uint8Array(W * H);
    for (y = 0; y < H; y++) { var ro = (H - 1 - y) * W * 4 + 3, mo = y * W; for (x = 0; x < W; x++) MASK[mo + x] = data[ro + x * 4] > 40 ? 1 : 0; }
    for (y = 0; y < H; y++) {
      var row = (H - 1 - y) * W * 4;
      var x1 = y === H - 1 ? Math.max(0, W - label.length - 2) : W;
      for (x = 0; x < x1; x++) {
        var o = row + x * 4, m = y * W + x;
        var r = data[o], g = data[o + 1], b = data[o + 2], a = data[o + 3];
        var lum = (0.3 * r + 0.59 * g + 0.11 * b) / 255;
        if (MASK[m]) {
          var L = x > 0 ? MASK[m - 1] : 1, Rr = x < W - 1 ? MASK[m + 1] : 1, U = y > 0 ? MASK[m - W] : 1, D = y < H - 1 ? MASK[m + W] : 1;
          var heat = (a / 255 - 0.3) / 0.7, ch, al, wm;
          if (L + Rr + U + D < 4) {
            // the skin of the wax
            var gx = Rr - L, gy = D - U;
            if (gx !== 0 && gy !== 0) ch = gx * gy > 0 ? '/' : '\\';
            else if (gy !== 0) ch = gy > 0 ? '_' : '-';
            else if (gx !== 0) ch = gx > 0 ? '(' : ')';
            else ch = '+';
            wm = 0.62; al = 0.95;
          } else {
            // isotherms: a thin line wherever the heat steps between this cell and the next
            var hq = Math.floor(a * 0.034 - t * 0.12 + lum * 1.2);
            var hr = x < W - 1 ? Math.floor(data[o + 7] * 0.034 - t * 0.12 + lum * 1.2) : hq;
            var hd = y < H - 1 ? Math.floor(data[o - W * 4 + 3] * 0.034 - t * 0.12 + lum * 1.2) : hq;
            if (hq !== hr || hq !== hd) { ch = hq !== hd ? '~' : ':'; wm = 0.55; al = 0.85; }
            else {
              var hs2 = ((x * 73856093) ^ (y * 19349663)) >>> 0;
              var jit = Math.sin(t * 0.7 + (hs2 & 255) * 0.0246) * 0.55;
              var li = (Math.pow(lum, 0.85) * RAMP_W.length + jit) | 0; li = li < 0 ? 0 : li >= RAMP_W.length ? RAMP_W.length - 1 : li;
              ch = RAMP_W[li]; wm = 0.16 + 0.5 * lum; al = 0.34 + 0.6 * lum;
            }
          }
          drawChar(ch, x, y, (r + (255 - r) * wm) | 0, (g + (255 - g) * wm) | 0, (b + (255 - b) * wm) | 0, al);
        } else {
          // the liquid: a dust of marks that thickens where it glows
          var hsh = ((x * 374761393 + y * 668265263) ^ ((x * y) << 3)) >>> 0; hsh = (hsh ^ (hsh >>> 13)) * 1274126177 >>> 0;
          var tw = (hsh & 1023) / 1023;
          var v = lum * 1.9 + 0.1 * Math.sin(t * (0.4 + tw) + tw * 40);
          if (tw > Math.min(0.24, 0.03 + v * v * 1.5)) continue;
          var qi = clamp((v * 1.9 * RAMP_L.length) | 0, 0, RAMP_L.length - 1);
          var lc = RAMP_L[qi];
          var bo = 1.7;
          drawChar(lc, x, y, Math.min(255, r * bo + 26) | 0, Math.min(255, g * bo + 26) | 0, Math.min(255, b * bo + 30) | 0, 0.55);
        }
      }
    }
    // bubbles
    var bub = s.bubbles, gl2 = PC[4];
    for (i = 0; i < bub.length; i++) {
      var q = bub[i];
      q.y -= q.v * dt; q.x += (Math.sin(t * 1.3 + q.ph) * 1.2 + s.flowX * 14) * dt;
      if (q.y < -1) { q.y = H + Math.random() * 3; q.x = Math.random() * W; q.v = 1.5 + Math.random() * 4; }
      if (q.x < 0) q.x += W; else if (q.x >= W) q.x -= W;
      var bx = q.x | 0, by = q.y | 0;
      if (by < 0 || by >= H - 1 || MASK[by * W + bx]) continue;
      var bc = q.s < 0.3 ? 'o' : q.s < 0.45 ? 'O' : q.s < 0.75 ? '.' : "'";
      var ba = 0.35 + 0.45 * (1 - by / H);
      drawChar(bc, bx, by, (150 + 105 * gl2[0]) | 0, (150 + 105 * gl2[1]) | 0, (150 + 105 * gl2[2]) | 0, ba);
    }
  } else if (!ok) {
    // no WebGL2 (or the context is gone): say so instead of a blank page
    var msg = 'lavalamp3d needs WebGL2';
    text(msg, (W - msg.length) >> 1, H >> 1, 255, 150, 90, 0.9);
  }

  text(label, W - label.length - 1, H - 1, 190, 180, 200, 0.55);
}

registerMode(MODE, { init: initLavalamp3d, render: renderLavalamp3d, cleanup: cleanupLavalamp3d });
