import { state } from './state.js';
import { resizeWebGL } from './webgl-renderer.js';

var INFO_BAR_H = 14; // bottom info bar height in CSS px

export function resize() {
  var w = window.innerWidth;
  var h = window.innerHeight - INFO_BAR_H;
  state.canvas.width = w * state.dpr;
  state.canvas.height = h * state.dpr;
  state.canvas.style.width = w + 'px';
  state.canvas.style.height = h + 'px';

  // Measure actual nav bar height so row-0 HUDs clear the tab bar on any viewport/font-size.
  // The hardcoded 32 was under-sized on iOS + small devices, clipping LVL/TIME text.
  var navEl = document.querySelector('nav');
  if (navEl && navEl.offsetHeight > 0) {
    // +2px breathing room so text baseline doesn't kiss the nav's border-bottom
    state.NAV_H = navEl.offsetHeight + 2;
  }

  // Font metrics — use a temporary 2D canvas for measurement
  // The scale multiplies the SETTLED default, not the pre-clamp value. On a
  // phone w/70 is only ~5.6 and the max(10,...) floor is what actually applies,
  // so scaling the raw expression would have jumped 10px straight to 5px —
  // quadrupling the cell count instead of the intended modest step down.
  var baseFont = Math.max(10, Math.min(16, w / 70));
  var scale = state.FONT_SCALE || 1;
  // 6px is the floor unless the mode asks for a lower one (state.FONT_MIN, same contract as FONT_SCALE).
  state.FONT_SIZE = scale === 1 ? baseFont : Math.max(state.FONT_MIN || 6, baseFont * scale);
  var measureCtx = state.ctx || document.createElement('canvas').getContext('2d');
  measureCtx.font = state.FONT_SIZE + 'px "JetBrains Mono", monospace';
  measureCtx.textBaseline = 'top';
  state.CHAR_W = measureCtx.measureText('M').width;
  state.CHAR_H = state.FONT_SIZE * 1.25;

  state.COLS = Math.floor(w / state.CHAR_W);
  state.ROWS = Math.floor((h - state.NAV_H) / state.CHAR_H);

  if (state.useWebGL) {
    resizeWebGL();
  } else if (state.ctx) {
    state.ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
    state.ctx.font = state.FONT_SIZE + 'px "JetBrains Mono", monospace';
    state.ctx.textBaseline = 'top';
  }
}
