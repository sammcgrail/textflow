import { clearCanvas, drawChar } from '../core/draw.js';
import { pointer } from '../core/pointer.js';
import { registerMode } from '../core/registry.js';
import { state } from '../core/state.js';
import { resize } from '../core/canvas.js';
import { VA_RAMP } from '../core/ramps.js';

// fractaldive: a raymarched 3D fractal (Mandelbulb <-> Mandelbox <-> kaleidoscopic IFS) rendered
// by a raw GLSL shader on its own WebGL2 canvas, screen-blended with the text canvas so it
// reads as sitting behind the glyphs.
//
// Two passes per frame:
//   1. a small "cone" pass (about one pixel per 6 CSS px). Its colour + log-depth is read back
//      for the ASCII layer and for the camera (tap picking, collision), and its second target
//      holds how far each cell's whole cone can safely travel.
//   2. the full-resolution pass, whose rays start at that safe distance instead of at the
//      camera, which roughly halves the steps per pixel.
// The full-resolution buffer scales itself to hold the frame rate.

var MODE = 'fractaldive';
var FONT_K = 0.78;
var FOCAL = 1.6;
var BOUND = 1.62;
var CELL_PX = 6;          // CSS px per cone-pass pixel
var D_MIN = 0.004, D_MAX = 9;

var FORMS = ['MANDELBULB', 'MANDELBOX', 'KALEIDO-IFS'];
// tap walks this list: form, parameter, how far the parameter breathes
var PRESETS = [
  { form: 0, p: 8.0, wob: 0.45, name: 'n' },
  { form: 1, p: 2.05, wob: 0.05, name: 's' },
  { form: 2, p: 0.16, wob: 0.05, name: 'a' },
  { form: 0, p: 5.0, wob: 0.35, name: 'n' },
  { form: 1, p: 2.75, wob: 0.07, name: 's' },
  { form: 2, p: 0.46, wob: 0.05, name: 'a' }
];

var VERT = '#version 300 es\nvoid main(){vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));gl_Position=vec4(p*2.-1.,0.,1.);}';

function fragSrc(low, mobile) {
  return '#version 300 es\nprecision highp float;\nprecision highp int;\n' +
    (low ? '#define LOWRES\n' : '') +
    '#define STEPS ' + (low ? 90 : (mobile ? 56 : 100)) + '\n' +
    '#define SHSTEPS ' + (low ? 14 : (mobile ? 10 : 20)) + '\n' +
    '#define AOSTEPS ' + (mobile && !low ? 4 : 5) + '\n' +
    '#define FOC ' + FOCAL.toFixed(2) + '\n' +
    '#define BR ' + BOUND.toFixed(2) + '\n' + `
uniform vec2 uRes;
uniform vec3 uRo, uRight, uUp, uFwd;
uniform float uTime, uMix, uPal, uPix, uDist, uDim, uConeAng;
uniform int uFormA, uFormB, uBoost;
uniform vec3 uParA, uParB;   // x = power / scale / twist
uniform vec4 uHud;
uniform sampler2D uCone;
#ifdef LOWRES
layout(location=0) out vec4 o0;
layout(location=1) out vec4 o1;
#else
out vec4 o0;
#endif

float deBulb(vec3 p, float pw, out vec4 trap){
  vec3 w = p; float m = dot(w,w); float dz = 1.0;
  trap = vec4(abs(w), m);
  int n = min(6 + uBoost, 14);
  for(int i=0;i<14;i++){
    if(i>=n) break;
    float r = max(sqrt(m), 1e-6);
    dz = pw*pow(r, pw-1.0)*dz + 1.0;
    float b = pw*acos(clamp(w.y/r,-1.0,1.0));
    float a = pw*atan(w.x, w.z);
    w = p + pow(r,pw)*vec3(sin(b)*sin(a), cos(b), sin(b)*cos(a));
    trap = min(trap, vec4(abs(w), m));
    m = dot(w,w);
    if(m>256.0) break;
  }
  return 0.25*log(max(m,1e-12))*sqrt(m)/dz;
}

float deBox(vec3 p, float sc, out vec4 trap){
  const float MR2 = 0.25;
  float as = abs(sc);
  float BS = 2.0*(as+1.0)/(as-1.0)/0.82;
  vec4 z = vec4(p*BS, 1.0), z0 = z;
  trap = vec4(1e9);
  vec4 sv = vec4(sc,sc,sc,as)/MR2;
  int n = min(10 + uBoost, 18);
  for(int i=0;i<18;i++){
    if(i>=n) break;
    z.xyz = clamp(z.xyz,-1.0,1.0)*2.0 - z.xyz;
    float r2 = dot(z.xyz,z.xyz);
    trap = min(trap, vec4(abs(z.xyz)*0.35, r2*0.2));
    z *= clamp(max(MR2/r2, MR2), 0.0, 1.0);
    z = z*sv + z0;
  }
  float d = (length(z.xyz) - abs(sc-1.0))/z.w - pow(as, float(1-n));
  // the box estimate collapses far from the set, which lives inside this cube: its distance is a safe floor
  return max(d/BS, length(max(abs(p)-0.83, 0.0)));
}

// kaleidoscopic IFS: a Menger sponge whose folds are twisted by the parameter
float deKifs(vec3 p, float ang, out vec4 trap){
  const float KS = 0.8;
  p /= KS;
  float s = 1.0;
  trap = vec4(1e9);
  float c1 = cos(ang), s1 = sin(ang), c2 = cos(ang*0.7), s2 = sin(ang*0.7);
  int n = min(5 + uBoost/2, 10);
  for(int i=0;i<10;i++){
    if(i>=n) break;
    p = abs(p);
    if(p.x<p.y) p.xy = p.yx;
    if(p.x<p.z) p.xz = p.zx;
    if(p.y<p.z) p.yz = p.zy;
    p.xy = mat2(c1,s1,-s1,c1)*p.xy;
    p.yz = mat2(c2,s2,-s2,c2)*p.yz;
    p = p*3.0 - 2.0;
    if(p.z < -1.0) p.z += 2.0;
    s *= 3.0;
    trap = min(trap, vec4(abs(p)*0.45, dot(p,p)*0.22));
  }
  vec3 q = abs(p) - 1.0;
  float d = (length(max(q,0.0)) + min(max(q.x,max(q.y,q.z)),0.0))/s;
  return d*KS*0.85;
}

float de(int f, vec3 p, vec3 par, out vec4 trap){
  if(f==0) return deBulb(p, par.x, trap);
  if(f==1) return deBox(p, par.x, trap);
  return deKifs(p, par.x, trap);
}

float map(vec3 p, out vec4 trap){
  vec4 ta; float da = de(uFormA, p, uParA, ta);
  if(uMix<=0.001){ trap = ta; return da; }
  vec4 tb; float db = de(uFormB, p, uParB, tb);
  trap = mix(ta, tb, uMix);
  return mix(da, db, uMix);
}
float mapd(vec3 p){ vec4 t; return map(p,t); }

vec3 pal(float x){ return 0.5 + 0.5*cos(6.2831853*(x*vec3(1.0,0.85,0.7) + uPal + vec3(0.0,0.33,0.67))); }

vec3 calcNormal(vec3 p, float h){
  const vec2 k = vec2(1.0,-1.0);
  return normalize(k.xyy*mapd(p+k.xyy*h) + k.yyx*mapd(p+k.yyx*h) + k.yxy*mapd(p+k.yxy*h) + k.xxx*mapd(p+k.xxx*h));
}

float softShadow(vec3 p, vec3 l, float sc){
  float res = 1.0, t = sc*0.012;
  for(int i=0;i<SHSTEPS;i++){
    float d = mapd(p + l*t);
    res = min(res, 9.0*d/t);
    t += clamp(d, sc*0.006, sc*0.16);
    if(res<0.02 || t>sc*1.3) break;
  }
  return clamp(res,0.0,1.0);
}

float calcAO(vec3 p, vec3 n, float sc){
  float occ = 0.0, w = 1.0;
  for(int i=0;i<AOSTEPS;i++){
    float h = sc*(0.006 + 0.034*float(i));
    occ += (h - mapd(p + n*h))*w;
    w *= 0.72;
  }
  return clamp(1.0 - 5.5*occ/sc, 0.0, 1.0);
}

float enc16(float t){ return clamp(log2(max(t,1e-4)/1e-4)/16.0, 0.0, 1.0); }

void main(){
  vec2 uv = (gl_FragCoord.xy*2.0 - uRes)/uRes.y;
  vec3 rd = normalize(uFwd*FOC + uRight*uv.x + uUp*uv.y);
  vec3 ro = uRo;

  vec3 bg = mix(vec3(0.004,0.005,0.014), vec3(0.016,0.009,0.032), 0.5+0.5*rd.y);
  bg += pal(0.55 + rd.x*0.12)*0.008;
  vec3 col = bg;

  float b = dot(ro,rd), c = dot(ro,ro) - BR*BR, h = b*b - c;
  bool hit = false;
  float tHit = 0.0, rim = 0.0, minr = 1e9, steps = 0.0, tCone = 0.0, coneOk = 0.0;
  vec4 trap = vec4(0.0);
  if(h>0.0){
    h = sqrt(h);
    rim = smoothstep(0.0, 0.7, h);
    float t0 = max(-b-h, 0.0), t1 = -b+h;
    if(t1>0.0){
      float t = t0;
#ifdef LOWRES
      for(int i=0;i<48;i++){
        float d = mapd(ro+rd*t);
        float cr = uConeAng*t;
        if(d < 2.0*cr + 1e-6){ coneOk = 1.0; break; }
        t += (d-cr)*0.9;
        if(t>t1) break;
      }
      tCone = t;
      t = min(t, t1);
#else
      vec4 cn = texture(uCone, gl_FragCoord.xy/uRes);
      if(cn.b>0.5){
        float v = (floor(cn.r*255.0+0.5) + cn.g)/255.0;
        t = max(t0, 1e-4*exp2(v*16.0)*0.985);
      }
#endif
      float d = 1.0;
      for(int i=0;i<STEPS;i++){
        d = map(ro+rd*t, trap);
        minr = min(minr, d/(t+1e-4));
        if(d < uPix*t){ tHit = t; hit = true; break; }
        t += d*0.92;
        steps += 1.0;
        if(t>t1) break;
      }
      if(!hit && t<=t1 && d < 10.0*uPix*t){ tHit = t; hit = true; }
    }
  }

  if(hit){
    vec3 p = ro + rd*tHit;
    float eps = max(uPix*tHit, 2e-6);
    vec3 n = calcNormal(p, eps*0.7);
    vec3 pp = p + n*eps*1.5;
    vec3 L = normalize(uRight*0.62 + uUp*0.66 - uFwd*0.42);
    float sc = tHit;
    float ao = calcAO(pp, n, sc);
    ao *= 1.0 - 0.45*steps/float(STEPS);
    float dif = clamp(dot(n,L),0.0,1.0);
    float sh = dif>0.001 ? softShadow(pp, L, sc) : 0.0;
    float bac = clamp(dot(n, normalize(-uRight*0.7 - uUp*0.3 - uFwd*0.3)),0.0,1.0);
    float fre = pow(clamp(1.0+dot(n,rd),0.0,1.0), 3.0);
    vec3 hv = normalize(L - rd);
    float spe = pow(clamp(dot(n,hv),0.0,1.0), 28.0);

    // orbit traps -> two palettes that drift against each other
    vec3 base = pal(1.15*sqrt(trap.w) + 0.3*trap.x);
    vec3 alt = pal(1.2*trap.y + 0.35 + uTime*0.011).zxy;
    base = mix(base, alt, clamp(1.5*trap.z, 0.0, 1.0)*0.65);
    base = mix(vec3(dot(base, vec3(0.33))), base, 1.25);
    base = clamp(base, 0.0, 1.0);
    base = mix(base, vec3(1.0,0.92,0.8), 0.25*pow(clamp(1.0-trap.w,0.0,1.0), 4.0));
    base = base*0.85 + 0.08;

    vec3 key = vec3(1.25,1.12,0.95);
    vec3 sky = mix(vec3(0.20,0.26,0.42), pal(0.7)*0.5, 0.35);
    vec3 lin = key*dif*sh*1.25 + sky*ao*(0.55+0.45*n.y) + pal(0.15)*bac*ao*0.35;
    col = base*lin;
    col += spe*sh*key*0.55;
    col += fre*ao*mix(vec3(0.5,0.7,1.0), pal(0.3), 0.5)*0.55;

    float fog = exp(-max(tHit - uDist*0.55, 0.0)/(uDist*1.6 + 0.25));
    col = mix(bg*3.0, col, fog);
  } else {
    float halo = exp(-minr*34.0)*rim;
    col += pal(0.25 + uTime*0.007)*halo*0.55 + vec3(1.0,0.9,0.8)*halo*halo*0.25;
  }

  col = col*1.12/(1.0+col*0.35);
  col = pow(clamp(col,0.0,1.0), vec3(0.4545));

#ifdef LOWRES
  float a = hit ? max(1.0/255.0, enc16(tHit)) : 0.0;
  o0 = vec4(col, a);
  float v = enc16(tCone)*255.0;
  o1 = vec4(floor(v)/255.0, fract(v), coneOk, 1.0);
#else
  vec2 q = gl_FragCoord.xy/uRes;
  col *= uDim;
  col *= 0.55 + 0.45*pow(16.0*q.x*q.y*(1.0-q.x)*(1.0-q.y), 0.18);
  vec2 hd = smoothstep(vec2(0.0), vec2(0.012,0.008), min(q-uHud.xy, uHud.zw-q));
  col *= 1.0 - 0.72*hd.x*hd.y;
  o0 = vec4(col, 1.0);
#endif
}`;
}

// ---- GL plumbing -----------------------------------------------------------------------
var R = null;     // everything GL: canvas, context, programs, targets
var S = null;     // camera + sim state
var G = null;     // text grid tables
var listening = false;

function compile(gl, type, src) {
  var s = gl.createShader(type);
  gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    var log = gl.getShaderInfoLog(s); gl.deleteShader(s);
    throw new Error('fractaldive shader: ' + log);
  }
  return s;
}
function program(gl, fs) {
  var p = gl.createProgram();
  var v = compile(gl, gl.VERTEX_SHADER, VERT), f = compile(gl, gl.FRAGMENT_SHADER, fs);
  gl.attachShader(p, v); gl.attachShader(p, f); gl.linkProgram(p);
  gl.deleteShader(v); gl.deleteShader(f);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('fractaldive link: ' + gl.getProgramInfoLog(p));
  var u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (var i = 0; i < n; i++) { var info = gl.getActiveUniform(p, i); u[info.name] = gl.getUniformLocation(p, info.name); }
  return { p: p, u: u };
}

function buildGL() {
  var gl = R.gl, mobile = state.isMobile;
  R.hi = program(gl, fragSrc(false, mobile));
  R.lo = program(gl, fragSrc(true, mobile));
  R.vao = gl.createVertexArray();
  R.fbo = gl.createFramebuffer();
  R.tex0 = gl.createTexture(); R.tex1 = gl.createTexture();
  R.pbo = null; R.sync = null;
  R.snap = new Float32Array(12); R.pose = new Float32Array(12);
  R.lw = 0; R.lh = 0;
  gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND);
}

function onLost(e) { e.preventDefault(); if (R) R.lost = true; }
function onRestored() { if (!R) return; try { buildGL(); R.lost = false; sizeTargets(); } catch (err) { R.failed = true; } }

function createGL() {
  var cv = document.createElement('canvas');
  cv.setAttribute('data-fractaldive', '1');
  var st = cv.style;
  st.position = 'fixed'; st.left = '0'; st.top = '0'; st.zIndex = '1';
  st.pointerEvents = 'none'; st.mixBlendMode = 'screen'; st.contain = 'strict';
  var gl = cv.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance', preserveDrawingBuffer: false });
  R = { cv: cv, gl: gl, failed: !gl, lost: false, scale: 0, cap: 1, capUntil: 0, lastChange: 0, lastRaise: -1e9, ema: 16.7, good: 0, frame: 0 };
  if (!gl) return;
  cv.addEventListener('webglcontextlost', onLost);
  cv.addEventListener('webglcontextrestored', onRestored);
  try { buildGL(); } catch (err) { R.failed = true; if (typeof console !== 'undefined') console.warn(err.message); return; }
  var host = state.canvas && state.canvas.parentNode ? state.canvas.parentNode : document.body;
  host.appendChild(cv);
}

function destroyGL() {
  if (!R) return;
  var gl = R.gl, cv = R.cv;
  cv.removeEventListener('webglcontextlost', onLost);
  cv.removeEventListener('webglcontextrestored', onRestored);
  if (gl) {
    try {
      if (R.hi) gl.deleteProgram(R.hi.p);
      if (R.lo) gl.deleteProgram(R.lo.p);
      if (R.tex0) gl.deleteTexture(R.tex0);
      if (R.tex1) gl.deleteTexture(R.tex1);
      if (R.fbo) gl.deleteFramebuffer(R.fbo);
      if (R.vao) gl.deleteVertexArray(R.vao);
      if (R.sync) gl.deleteSync(R.sync);
      if (R.pbo) gl.deleteBuffer(R.pbo);
      var ext = gl.getExtension('WEBGL_lose_context');
      if (ext) ext.loseContext();
    } catch (err) { /* context already gone */ }
  }
  if (cv.parentNode) cv.parentNode.removeChild(cv);
  cv.width = 1; cv.height = 1;
  R = null;
}

// CSS box of the text canvas, and the two render targets sized from it
function sizeTargets() {
  if (!R || R.failed) return;
  var gl = R.gl, rect = state.canvas.getBoundingClientRect();
  var cw = Math.max(1, rect.width), ch = Math.max(1, rect.height);
  R.cssW = cw; R.cssH = ch;
  R.cv.style.left = rect.left + 'px'; R.cv.style.top = rect.top + 'px';
  R.cv.style.width = cw + 'px'; R.cv.style.height = ch + 'px';
  var full = cw * ch * state.dpr * state.dpr;
  R.minScale = Math.min(1, Math.sqrt(50000 / full));
  if (!R.scale) R.scale = Math.min(1, Math.sqrt((state.isMobile ? 420000 : 1300000) / full));
  applyScale();
  var lw = Math.max(8, Math.ceil(cw / CELL_PX)), lh = Math.max(8, Math.ceil(ch / CELL_PX));
  if (lw !== R.lw || lh !== R.lh) {
    R.lw = lw; R.lh = lh;
    R.px = new Uint8Array(lw * lh * 4);
    R.havePx = false;
    if (R.sync) { gl.deleteSync(R.sync); R.sync = null; }
    if (R.pbo) { gl.deleteBuffer(R.pbo); R.pbo = null; }
    var ts = [R.tex0, R.tex1];
    gl.bindFramebuffer(gl.FRAMEBUFFER, R.fbo);
    for (var i = 0; i < 2; i++) {
      gl.bindTexture(gl.TEXTURE_2D, ts[i]);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, lw, lh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, ts[i], 0);
    }
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }
}
function applyScale() {
  var w = Math.max(16, Math.round(R.cssW * state.dpr * R.scale)), h = Math.max(16, Math.round(R.cssH * state.dpr * R.scale));
  if (R.cv.width !== w || R.cv.height !== h) { R.cv.width = w; R.cv.height = h; }
}

// hold the frame rate by resizing the full-resolution buffer
function adapt(ms, now) {
  R.ema += (ms - R.ema) * 0.08;
  if (R.pin) return;
  if (now < R.lastChange + 500) return;
  if (now > R.capUntil) R.cap = 1;
  var s = R.scale;
  if (R.ema > 19.5 && s > R.minScale) {
    if (now - R.lastRaise < 3500) { R.cap = Math.max(R.minScale, s * 0.9); R.capUntil = now + 20000; }
    s *= R.ema > 30 ? 0.7 : 0.86;
    R.good = 0;
  } else if (R.ema < 17.6 && s < R.cap) {
    if (++R.good > 80) { s *= 1.09; R.good = 0; R.lastRaise = now; }
  } else R.good = 0;
  s = Math.max(R.minScale, Math.min(R.cap, Math.min(1, s)));
  if (s !== R.scale) { R.scale = s; R.lastChange = now; R.ema = 16.7; applyScale(); }
}

// ---- camera ----------------------------------------------------------------------------
function homeDist() {
  var asp = R && R.cssH ? R.cssW / R.cssH : 1;
  return Math.max(2.55, FOCAL * 1.3 / Math.min(1, asp * 1.3));
}
function newSim() {
  var hd = Math.log(homeDist() * 0.92);
  return {
    t: 0, last: 0,
    yaw: 0.7, pitch: 0.32, logD: hd, T: [0, 0, 0],
    gYaw: 0.7, gPitch: 0.32, gLogD: hd, gT: [0, 0, 0],
    preset: 0, from: 0, mix: 0, morphing: false, parA: PRESETS[0].p, parB: PRESETS[0].p,
    palShift: 0, lastInput: -100, flyUntil: 0, dived: false,
    dragging: false, lx: 0, ly: 0, tap: null, taps: [], ignoreUntil: 0,
    minDepth: 1e9, centerDepth: -1, centerP: null, flash: 0,
    ro: [0, 0, 3], fwd: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], D: 3
  };
}
function camPos(yaw, pitch, logD, T, out) {
  var D = Math.exp(logD), cp = Math.cos(pitch);
  out[0] = T[0] + D * cp * Math.sin(yaw); out[1] = T[1] + D * Math.sin(pitch); out[2] = T[2] + D * cp * Math.cos(yaw);
  return out;
}
var _a = [0, 0, 0], _b = [0, 0, 0], _c = [0, 0, 0];
function basis() {
  var s = S, D = Math.exp(s.logD);
  camPos(s.yaw, s.pitch, s.logD, s.T, s.ro);
  var fx = s.T[0] - s.ro[0], fy = s.T[1] - s.ro[1], fz = s.T[2] - s.ro[2], fl = Math.sqrt(fx * fx + fy * fy + fz * fz) || 1;
  fx /= fl; fy /= fl; fz /= fl;
  // right = fwd x worldUp
  var rx = -fz, rz = fx, rl = Math.sqrt(rx * rx + rz * rz) || 1; rx /= rl; rz /= rl;
  s.fwd[0] = fx; s.fwd[1] = fy; s.fwd[2] = fz;
  s.right[0] = rx; s.right[1] = 0; s.right[2] = rz;
  s.up[0] = -rz * fy; s.up[1] = rz * fx - rx * fz; s.up[2] = rx * fy;
  s.D = D;
}
function decodeDepth(a) { return 1e-4 * Math.pow(2, a / 255 * 16); }
// ray through a CSS pixel of the text canvas, for the camera pose the readback was drawn with
function rayAt(px, py, out) {
  var P = R.pose, u = (2 * px - R.cssW) / R.cssH, v = (R.cssH - 2 * py) / R.cssH;
  var x = P[3] * FOCAL + P[6] * u + P[9] * v, y = P[4] * FOCAL + P[7] * u + P[10] * v, z = P[5] * FOCAL + P[8] * u + P[11] * v;
  var l = Math.sqrt(x * x + y * y + z * z);
  out[0] = x / l; out[1] = y / l; out[2] = z / l; return out;
}
// depth under a CSS pixel from the last readback: nearest hit in a small neighbourhood, or -1
function depthAt(px, py, rad) {
  if (!R || !R.havePx) return -1;
  var lx = Math.floor(px / R.cssW * R.lw), ly = R.lh - 1 - Math.floor(py / R.cssH * R.lh), best = -1, bd = 1e9;
  for (var dy = -rad; dy <= rad; dy++) for (var dx = -rad; dx <= rad; dx++) {
    var x = lx + dx, y = ly + dy;
    if (x < 0 || y < 0 || x >= R.lw || y >= R.lh) continue;
    var a = R.px[(y * R.lw + x) * 4 + 3];
    if (!a) continue;
    var d2 = dx * dx + dy * dy;
    if (d2 < bd) { bd = d2; best = a; }
  }
  return best < 0 ? -1 : decodeDepth(best);
}

function goHome(s) {
  s.gT[0] = 0; s.gT[1] = 0; s.gT[2] = 0;
  s.gLogD = Math.log(homeDist());
  s.dived = false; s.flyUntil = s.t + 2.2;
}
// pivot on what is in front of the camera, without moving the camera
function retarget(s) {
  if (!s.centerP || s.t < s.flyUntil) return;
  var cd = (s.centerP[0] - s.ro[0]) * s.fwd[0] + (s.centerP[1] - s.ro[1]) * s.fwd[1] + (s.centerP[2] - s.ro[2]) * s.fwd[2];
  if (cd <= D_MIN) return;
  if (Math.abs(Math.log(cd / s.D)) < 0.08) return;
  var dl = s.gLogD - s.logD;
  for (var i = 0; i < 3; i++) { s.T[i] = s.ro[i] + s.fwd[i] * cd; s.gT[i] = s.T[i]; }
  s.logD = Math.log(cd); s.gLogD = s.logD + dl;
  s.dived = true;
}
function zoomBy(dl) {
  var s = S; if (!s) return;
  if (dl < 0) retarget(s);
  s.gLogD = Math.max(Math.log(D_MIN), Math.min(Math.log(D_MAX), s.gLogD + dl));
  s.lastInput = s.t;
  if (dl > 0 && s.gLogD > Math.log(homeDist() * 0.8) && s.dived) goHome(s);
}
function flyTo(px, py) {
  var s = S, d = depthAt(px, py, 2);
  s.lastInput = s.t;
  if (d < 0) { goHome(s); s.flash = 1; return; }
  var rd = rayAt(px, py, _a);
  for (var i = 0; i < 3; i++) s.gT[i] = R.pose[i] + rd[i] * d;
  var far = Math.hypot(s.gT[0] - s.ro[0], s.gT[1] - s.ro[1], s.gT[2] - s.ro[2]);
  s.gLogD = Math.log(Math.max(D_MIN, far * 0.42));
  s.dived = true; s.flyUntil = s.t + 2.4; s.flash = 1;
}
function morph() {
  var s = S;
  if (s.morphing) return;
  s.from = s.preset; s.preset = (s.preset + 1) % PRESETS.length;
  s.morphing = true; s.mix = 0; s.lastInput = s.t - 1.5;
  goHome(s);
}

// ---- input the pointer core does not carry: wheel + pinch -------------------------------
var pinch0 = 0, pinchLog = 0;
var downX = 0, downY = 0, multi = false;
function tapUp(x, y, t) { if (S && state.currentMode === MODE && Math.hypot(x - downX, y - downY) < 10) S.taps.push({ t: t, x: x, y: y }); }
function onMouseDown(e) { downX = e.clientX; downY = e.clientY; }
function onMouseUp(e) { tapUp(e.clientX, e.clientY, e.timeStamp); }
function onWheel(e) {
  if (state.currentMode !== MODE) return;
  e.preventDefault();
  var dy = e.deltaY * (e.deltaMode === 1 ? 30 : 1);
  zoomBy(Math.max(-0.6, Math.min(0.6, dy * 0.0016)));
}
function touchDist(e) { var a = e.touches[0], b = e.touches[1]; return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); }
function onTouchStart(e) {
  if (e.touches.length === 1) { multi = false; downX = e.touches[0].clientX; downY = e.touches[0].clientY; } else multi = true;
  if (state.currentMode !== MODE || !S) return;
  if (e.touches.length === 2) { pinch0 = touchDist(e); retarget(S); pinchLog = S.gLogD; S.tap = null; }
}
function onTouchMove(e) {
  if (state.currentMode !== MODE || !S || e.touches.length < 2 || pinch0 <= 0) return;
  var d = touchDist(e);
  if (d > 4) {
    S.gLogD = Math.max(Math.log(D_MIN), Math.min(Math.log(D_MAX), pinchLog - Math.log(d / pinch0) * 1.4));
    S.lastInput = S.t;
    if (S.dived && S.gLogD > Math.log(homeDist() * 0.8)) { goHome(S); pinchLog = S.gLogD; pinch0 = d; }
  }
}
function onTouchEnd(e) {
  if (e.type === 'touchend' && !multi && e.touches.length === 0 && e.changedTouches.length) tapUp(e.changedTouches[0].clientX, e.changedTouches[0].clientY, e.timeStamp);
  if (e.touches.length < 2 && pinch0 > 0) { pinch0 = 0; if (S) { S.ignoreUntil = S.t + 0.4; S.dragging = false; } }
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
  cv[f]('mousedown', onMouseDown);
  cv[f]('mouseup', onMouseUp);
  listening = on;
}

// ---- lifecycle -------------------------------------------------------------------------
function buildGrid() {
  var W = state.COLS, H = state.ROWS, n = W * H;
  var idx = new Int32Array(n);
  for (var y = 0; y < H; y++) for (var x = 0; x < W; x++) {
    var cx = (x + 0.5) * state.CHAR_W, cy = state.NAV_H + (y + 0.5) * state.CHAR_H;
    var lx = Math.min(R.lw - 1, Math.max(0, Math.floor(cx / R.cssW * R.lw)));
    var ly = Math.min(R.lh - 1, Math.max(0, R.lh - 1 - Math.floor(cy / R.cssH * R.lh)));
    idx[y * W + x] = (ly * R.lw + lx) * 4;
  }
  G = { w: W, h: H, cw: state.CHAR_W, idx: idx, a: new Uint8Array(n), lw: R.lw, lh: R.lh };
}

function initFractaldive() {
  if (state.FONT_SCALE !== FONT_K) { state.FONT_SCALE = FONT_K; resize(); }
  if (!R) createGL();
  if (R && !R.failed) { sizeTargets(); buildGrid(); } else G = { w: state.COLS, h: state.ROWS, cw: state.CHAR_W, idx: null, a: null };
  if (!S) S = newSim();
  listen(true);
  // test hook for the screenshot harness
  window.__fractaldive = function (o) {
    if (o && R && o.scale) { R.pin = true; R.scale = o.scale; applyScale(); }
    if (o && R && o.scale === 0) R.pin = false;
    if (o && S && o.preset !== undefined) { S.preset = S.from = o.preset % PRESETS.length; S.morphing = false; S.mix = 0; }
    if (o && S && o.yaw !== undefined) { S.yaw = S.gYaw = o.yaw; S.lastInput = S.t; }
    return S && R && {
      form: FORMS[PRESETS[S.preset].form], preset: S.preset, mix: +S.mix.toFixed(3), dist: S.D, yaw: S.yaw, pitch: S.pitch,
      target: S.T.slice(), minDepth: S.minDepth, centerDepth: S.centerDepth, scale: R.scale, ema: R.ema,
      buf: [R.cv.width, R.cv.height], low: [R.lw, R.lh], failed: R.failed, lost: R.lost, dived: S.dived
    };
  };
}
function cleanupFractaldive() {
  listen(false);
  destroyGL();
  if (state.FONT_SCALE !== 1) { state.FONT_SCALE = 1; resize(); }
  G = null; S = null; pinch0 = 0;
  try { delete window.__fractaldive; } catch (err) { window.__fractaldive = undefined; }
}

// ---- per-frame -------------------------------------------------------------------------
function paramOf(i, t) { var p = PRESETS[i]; return p.p + p.wob * Math.sin(t * 0.23 + i * 1.7); }

function update(dt) {
  var s = S, W = state.COLS, i;
  s.t += dt;
  var active = state.currentMode === MODE;

  // taps arrive as timestamped events (so two inside one slow frame still count as two):
  // a second one inside 330 ms is a dive, a lone one morphs
  if (pointer.clicked && active) pointer.clicked = false;
  if (s.taps.length) {
    for (i = 0; i < s.taps.length; i++) {
      var tp = s.taps[i];
      if (s.t < s.ignoreUntil || !active) continue;
      if (s.tap && tp.t - s.tap.t < 330 && Math.hypot(tp.x - s.tap.x, tp.y - s.tap.y) < 44) { s.tap = null; flyTo(tp.x - R.cssLeft, tp.y - R.cssTop); }
      else s.tap = tp;
    }
    s.taps.length = 0;
    s.dragging = false;
  } else if (pointer.down && active && pinch0 <= 0 && s.t >= s.ignoreUntil) {
    if (!s.dragging) { s.dragging = true; s.lx = pointer.x; s.ly = pointer.y; }
    else {
      var dx = pointer.x - s.lx, dy = pointer.y - s.ly;
      s.lx = pointer.x; s.ly = pointer.y;
      if (dx || dy) {
        var k = 5.2 / Math.max(320, Math.min(R.cssW, R.cssH) * 1.4);
        s.gYaw -= dx * k; s.gPitch = Math.max(-1.45, Math.min(1.45, s.gPitch + dy * k));
        s.lastInput = s.t;
      }
    }
  } else s.dragging = false;
  if (s.tap && performance.now() - s.tap.t >= 330) { s.tap = null; morph(); }

  // morph between presets
  if (s.morphing) {
    s.mix += dt / 2.6;
    if (s.mix >= 1) { s.mix = 0; s.morphing = false; s.from = s.preset; }
  }
  s.palShift += dt * 0.016;
  s.flash *= Math.exp(-dt * 3);

  // idle glide: a slow orbit that nods and breathes in and out
  var idle = Math.max(0, Math.min(1, (s.t - s.lastInput - 2.5) / 2.5));
  idle = idle * idle * (3 - 2 * idle);
  if (idle > 0 && !s.dragging) {
    s.gYaw += dt * idle * (s.dived ? 0.05 : 0.11);
    if (!s.dived) {
      s.gPitch += (0.42 * Math.sin(s.t * 0.13 + 0.6) - s.gPitch) * Math.min(1, dt * 0.35) * idle;
      var want = Math.log(homeDist() * (0.8 + 0.2 * Math.cos(s.t * 0.09)));
      s.gLogD += (want - s.gLogD) * Math.min(1, dt * 0.3) * idle;
    } else {
      s.gPitch += Math.cos(s.t * 0.17) * 0.02 * dt * idle;
    }
  }

  // ease toward the goals, never moving further per frame than half the clearance
  var fly = s.t < s.flyUntil;
  var k1 = 1 - Math.exp(-dt * (fly ? 2.6 : 7)), k2 = 1 - Math.exp(-dt * (fly ? 2.2 : 6));
  var ny = s.yaw + (s.gYaw - s.yaw) * k1, np = s.pitch + (s.gPitch - s.pitch) * k1, nl = s.logD + (s.gLogD - s.logD) * k2;
  for (i = 0; i < 3; i++) _c[i] = s.T[i] + (s.gT[i] - s.T[i]) * k2;
  var f = 1;
  if (!s.morphing && s.minDepth < 1e8) {
    camPos(s.yaw, s.pitch, s.logD, s.T, _a); camPos(ny, np, nl, _c, _b);
    var mv = Math.hypot(_b[0] - _a[0], _b[1] - _a[1], _b[2] - _a[2]);
    var outward = Math.hypot(_b[0], _b[1], _b[2]) > Math.hypot(_a[0], _a[1], _a[2]) && nl > s.logD;
    var lim = Math.max(0, s.minDepth - Math.hypot(s.ro[0] - R.pose[0], s.ro[1] - R.pose[1], s.ro[2] - R.pose[2])) * 0.5;
    if (mv > lim && !outward) {
      f = lim / mv;
      // do not let goals run away while we are held back
      s.gYaw = s.yaw + (s.gYaw - s.yaw) * 0.92; s.gPitch = s.pitch + (s.gPitch - s.pitch) * 0.92;
      if (s.gLogD < s.logD) s.gLogD = s.logD + (s.gLogD - s.logD) * 0.92;
    }
    // nose against the surface: back away
    if (s.minDepth < s.D * 0.012) s.gLogD = Math.min(Math.log(D_MAX), s.gLogD + dt * 0.8);
  }
  s.yaw += (ny - s.yaw) * f; s.pitch += (np - s.pitch) * f; s.logD += (nl - s.logD) * f;
  for (i = 0; i < 3; i++) s.T[i] += (_c[i] - s.T[i]) * f;
  basis();
}

function setUniforms(gl, pr, w, h, pixW) {
  var s = S, u = pr.u, pa = PRESETS[s.from], pb = PRESETS[s.preset];
  var m = s.morphing ? s.mix * s.mix * (3 - 2 * s.mix) : 0;
  gl.useProgram(pr.p);
  gl.uniform2f(u.uRes, w, h);
  gl.uniform3fv(u.uRo, s.ro); gl.uniform3fv(u.uRight, s.right); gl.uniform3fv(u.uUp, s.up); gl.uniform3fv(u.uFwd, s.fwd);
  gl.uniform1f(u.uTime, s.t); gl.uniform1f(u.uPal, s.palShift + 0.04 + (s.from + (s.preset - s.from + (s.preset < s.from ? PRESETS.length : 0)) * m) * 0.19);
  gl.uniform1f(u.uPix, pixW); gl.uniform1f(u.uDist, s.D); gl.uniform1f(u.uDim, 0.9);
  var same = pa.form === pb.form;
  // one form: slide the parameter. two forms: blend the distance fields.
  gl.uniform1i(u.uFormA, pa.form); gl.uniform1i(u.uFormB, pb.form);
  var a = paramOf(s.from, s.t), b = paramOf(s.preset, s.t);
  if (same) { gl.uniform3f(u.uParA, a + (b - a) * m, 0, 0); gl.uniform3f(u.uParB, b, 0, 0); gl.uniform1f(u.uMix, 0); s.parNow = a + (b - a) * m; }
  else { gl.uniform3f(u.uParA, a, 0, 0); gl.uniform3f(u.uParB, b, 0, 0); gl.uniform1f(u.uMix, m); s.parNow = m < 0.5 ? a : b; }
  gl.uniform1i(u.uBoost, Math.max(0, Math.min(8, Math.round(1.5 * Math.log2(homeDist() / Math.max(1e-4, s.D))) + 1)));
}

// a readback has landed in R.px: note the pose it was drawn with, the clearance and the centre hit
function gotPixels() {
  var s = S;
  R.havePx = true;
  R.pose.set(R.snap);
  var px = R.px, n = R.lw * R.lh * 4, mn = 256;
  for (var i = 3; i < n; i += 4) { var a = px[i]; if (a && a < mn) mn = a; }
  s.minDepth = mn < 256 ? decodeDepth(mn) : 1e9;
  var cd = depthAt(R.cssW * 0.5, R.cssH * 0.5, 1);
  s.centerDepth = cd;
  s.centerP = cd > 0 ? [R.pose[0] + R.pose[3] * cd, R.pose[1] + R.pose[4] * cd, R.pose[2] + R.pose[5] * cd] : null;
}

function renderGL() {
  var gl = R.gl, s = S;
  var st = R.sync ? gl.clientWaitSync(R.sync, 0, 0) : gl.TIMEOUT_EXPIRED;
  if (st === gl.WAIT_FAILED) { gl.deleteSync(R.sync); R.sync = null; gl.deleteBuffer(R.pbo); R.pbo = null; }
  else if (st === gl.ALREADY_SIGNALED || st === gl.CONDITION_SATISFIED) {
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, R.pbo);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, R.px);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.deleteSync(R.sync); R.sync = null;
    gl.deleteBuffer(R.pbo); R.pbo = null;
    gotPixels();
  }
  gl.bindVertexArray(R.vao);
  // cone pass
  gl.bindFramebuffer(gl.FRAMEBUFFER, R.fbo);
  gl.viewport(0, 0, R.lw, R.lh);
  setUniforms(gl, R.lo, R.lw, R.lh, 1.4 / (R.lh * FOCAL));
  gl.uniform1f(R.lo.u.uConeAng, 1.6 / (R.lh * FOCAL));
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  // read the cone pass back through a pixel-pack buffer: the copy lands a frame or two later
  // and never stalls the GPU the way a direct readPixels does
  if (R.ema > 50 && !R.sync) {
    // too slow for a deferred copy to matter: read directly so the glyphs do not trail the picture
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.readPixels(0, 0, R.lw, R.lh, gl.RGBA, gl.UNSIGNED_BYTE, R.px);
    for (var q0 = 0; q0 < 3; q0++) { R.snap[q0] = s.ro[q0]; R.snap[3 + q0] = s.fwd[q0]; R.snap[6 + q0] = s.right[q0]; R.snap[9 + q0] = s.up[q0]; }
    gotPixels();
  } else if (!R.sync) {
    // a fresh buffer per read: Chrome keeps a shadow copy per buffer and complains when one is reused
    R.pbo = gl.createBuffer();
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, R.pbo);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, R.lw * R.lh * 4, gl.STREAM_READ);
    gl.readPixels(0, 0, R.lw, R.lh, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    R.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    for (var q = 0; q < 3; q++) { R.snap[q] = s.ro[q]; R.snap[3 + q] = s.fwd[q]; R.snap[6 + q] = s.right[q]; R.snap[9 + q] = s.up[q]; }
    gl.flush();
  }
  // full-resolution pass
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  var w = R.cv.width, h = R.cv.height;
  gl.viewport(0, 0, w, h);
  setUniforms(gl, R.hi, w, h, 1.5 / (h * FOCAL));
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, R.tex1);
  gl.uniform1i(R.hi.u.uCone, 0);
  var hud = G.hud;
  gl.uniform4f(R.hi.u.uHud, hud[0], hud[1], hud[2], hud[3]);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.bindVertexArray(null);
  R.frame++;
}

function text(str, x, y, r, g, b, a) {
  for (var i = 0; i < str.length; i++) if (str.charCodeAt(i) !== 32 && x + i >= 0 && x + i < state.COLS) drawChar(str[i], x + i, y, r, g, b, a);
}
function fmt(v) { return (v < 0 ? '-' : '+') + Math.abs(v).toFixed(3); }
function hash(x, y) { var h = Math.imul(x ^ Math.imul(y, 0x27d4eb2d), 0x85ebca6b); h ^= h >>> 15; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 13; return (h >>> 0) / 4294967296; }

var STARS = '.+*:', HALO = '.:-=+*';
function drawText() {
  var g = G, s = S, W = g.w, H = g.h, px = R.px, idx = g.idx, A = g.a, x, y, i;
  var RL = VA_RAMP.length - 1;
  for (i = 0; i < W * H; i++) A[i] = px[idx[i] + 3];
  var sx = Math.floor(s.yaw * 22), sy = Math.floor(s.pitch * 14), tw = s.t * 1.7;
  var hudTop = H - 5, hudW = g.hudCols;
  for (y = 0; y < H; y++) {
    var row = y * W, inHudRow = y >= hudTop;
    for (x = 0; x < W; x++) {
      if (inHudRow && x < hudW) continue;
      i = row + x;
      var o = idx[i], r = px[o], gg = px[o + 1], b = px[o + 2], a = A[i];
      var lum = (0.299 * r + 0.587 * gg + 0.114 * b) / 255;
      if (!a) {
        // open space: the halo, then a drifting field of sparse stars
        if (lum > 0.26) {
          var hl = Math.min(1, (lum - 0.26) * 2.6);
          if (hash(x, y + ((tw * 3) | 0)) < 0.25 + 0.6 * hl) drawChar(HALO[(hl * 5.99) | 0], x, y, Math.min(255, r * 1.6 + 40) | 0, Math.min(255, gg * 1.6 + 40) | 0, Math.min(255, b * 1.6 + 50) | 0, 0.25 + 0.5 * hl);
        } else {
          var hs = hash(x + sx, y - sy);
          if (hs < 0.012) {
            var tk = 0.5 + 0.5 * Math.sin(tw + hs * 29000);
            drawChar(STARS[(hs * 1810) & 3], x, y, 160, 180, 240, 0.15 + 0.55 * tk * tk);
          }
        }
        continue;
      }
      // surface: glyph weight follows the light, depth breaks become line strokes
      var aL = x > 0 ? A[i - 1] : a, aR = x < W - 1 ? A[i + 1] : a, aU = y > 0 ? A[i - W] : a, aD = y < H - 1 ? A[i + W] : a;
      var gx = (aR || 255) - (aL || 255), gy = (aD || 255) - (aU || 255), agx = gx < 0 ? -gx : gx, agy = gy < 0 ? -gy : gy;
      var m = r > gg ? (r > b ? r : b) : (gg > b ? gg : b), kk = m > 8 ? 255 / m : 1;
      var ch, al;
      if (agx + agy > 7) {
        ch = agx > 2 * agy ? '|' : agy > 2 * agx ? '-' : ((gx > 0) === (gy > 0) ? '/' : '\\');
        al = 0.5 + 0.5 * lum;
        r = (r * kk * 0.6 + 100) | 0; gg = (gg * kk * 0.6 + 100) | 0; b = (b * kk * 0.6 + 100) | 0;
      } else {
        var v = lum * 1.08 + (hash(x, y + ((tw * 2) | 0)) - 0.5) * 0.05;
        v = v < 0 ? 0 : v > 1 ? 1 : v;
        ch = VA_RAMP[1 + ((Math.pow(v, 0.85) * (RL - 1)) | 0)];
        if (v < 0.1) continue;
        al = 0.1 + 0.52 * Math.pow(lum, 1.4);
        var q = 0.55 + 0.45 * lum;
        r = (r * (1 - q) + r * kk * q) | 0; gg = (gg * (1 - q) + gg * kk * q) | 0; b = (b * (1 - q) + b * kk * q) | 0;
      }
      drawChar(ch, x, y, r > 255 ? 255 : r, gg > 255 ? 255 : gg, b > 255 ? 255 : b, al > 1 ? 1 : al);
    }
  }
}

function drawHud() {
  var s = S, H = state.ROWS, W = state.COLS, p = PRESETS[s.morphing && s.mix < 0.5 ? s.from : s.preset];
  var par = s.parNow === undefined ? p.p : s.parNow;
  var zoom = homeDist() / s.D;
  var l0 = 'FRACTALDIVE // ' + FORMS[p.form] + ' ' + p.name + '=' + par.toFixed(2) + (s.morphing ? ' ~' : '');
  var l1 = 'depth ' + (s.centerDepth > 0 ? s.centerDepth.toFixed(s.centerDepth < 0.1 ? 4 : 3) : '  inf') + '  zoom x' + (zoom < 10 ? zoom.toFixed(2) : zoom.toFixed(0));
  var l2 = 'pos ' + fmt(s.ro[0]) + ' ' + fmt(s.ro[1]) + ' ' + fmt(s.ro[2]);
  var l3 = 'res ' + Math.round(R.scale * 100) + '%  ' + R.cv.width + 'x' + R.cv.height;
  var l4 = W < 70 ? 'drag orbit  pinch zoom  2xtap dive  tap morph' : 'drag: orbit   scroll/pinch: zoom   double-tap: dive   tap: morph';
  var fl = s.flash, c = 190 + 60 * fl;
  text(l0, 1, H - 5, 255, 236, 200, 1);
  text(l1, 1, H - 4, c, c, 255, 0.95);
  text(l2, 1, H - 3, 170, 200, 255, 0.85);
  text(l3, 1, H - 2, 140, 160, 210, 0.7);
  text(l4, 1, H - 1, 150, 150, 175, 0.75);
}

function renderFractaldive() {
  clearCanvas();
  if (!S || !G || G.w !== state.COLS || G.h !== state.ROWS || G.cw !== state.CHAR_W || (R && !R.failed && (G.lw !== R.lw || G.lh !== R.lh))) initFractaldive();
  var now = performance.now();
  var ms = S.last ? now - S.last : 16.7; S.last = now;
  var W = state.COLS, H = state.ROWS;

  if (!R || R.failed || R.lost) {
    if (pointer.clicked && state.currentMode === MODE) pointer.clicked = false;
    text(R && R.lost ? 'fractaldive: waiting for the GPU...' : 'fractaldive needs WebGL2', 2, (H / 2) | 0, 255, 200, 160, 1);
    return;
  }

  // keep the layer glued to the text canvas (address bar, rotation)
  var rect = state.canvas.getBoundingClientRect();
  R.cssTop = rect.top; R.cssLeft = rect.left;
  if (Math.abs(rect.width - R.cssW) > 0.5 || Math.abs(rect.height - R.cssH) > 0.5) { sizeTargets(); buildGrid(); }

  // HUD panel: 5 rows bottom-left, dimmed in the shader so it stays readable
  var hudCols = Math.min(W, W < 70 ? 46 : 66);
  G.hudCols = hudCols;
  var hy1 = (state.NAV_H + (H - 5) * state.CHAR_H - 3) / R.cssH, hy2 = (state.NAV_H + H * state.CHAR_H + 2) / R.cssH;
  G.hud = [-0.05, 1 - hy2, (hudCols * state.CHAR_W + 4) / R.cssW, 1 - hy1];

  if (ms < 1000) adapt(Math.min(100, ms), now);   // a longer gap is a hidden tab coming back, not a slow frame
  update(Math.min(0.1, ms / 1000));
  renderGL();
  if (R.havePx) drawText();
  drawHud();
}

registerMode(MODE, { init: initFractaldive, render: renderFractaldive, cleanup: cleanupFractaldive });
