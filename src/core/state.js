// Shared mutable state — all modules import this same object
export const state = {
  canvas: null,
  ctx: null,
  currentMode: 'lava',
  COLS: 0,
  ROWS: 0,
  time: 0,
  CHAR_W: 0,
  CHAR_H: 0,
  FONT_SIZE: 0,
  // Per-mode font multiplier. 1 = the shared default; a mode that needs a
  // denser grid sets this in init() and MUST reset it in cleanup().
  FONT_SCALE: 1,
  // Per-mode floor for the scaled font, CSS px (0 = the default 6). Set with FONT_SCALE, reset to 0 in cleanup().
  FONT_MIN: 0,
  // Per-mode MSDF glyph weight (0 = normal, ~0.05-0.1 = bolder). Same contract as FONT_SCALE:
  // set it in init(), reset it to 0 in cleanup().
  GLYPH_WEIGHT: 0,
  NAV_H: 32,
  dpr: 1,
  isMobile: false,
  buttons: null,
  gl: null,
  useWebGL: false,
};
