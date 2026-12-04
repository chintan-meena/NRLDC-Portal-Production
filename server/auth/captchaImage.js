/**
 * auth/captchaImage.js — Draws the CAPTCHA picture. No dependencies.
 *
 * The previous picture came from svg-captcha, which is not hard to read by
 * machine: it is an SVG in which every character is a vector path traced from
 * one fixed font, and the noise lines are styled differently from the letters,
 * so a script can drop the noise and match each path to its letter without
 * ever looking at pixels. Public solvers do exactly that.
 *
 * This one is a raster image (PNG), so there is no structure to parse — only
 * pixels. The characters come from a stroke font defined below rather than a
 * font file, so nothing depends on what is installed on the server, and the
 * shapes are not a stock font an OCR model was trained on. Each picture:
 *
 *   - draws each character at its own rotation, shear, size, stroke weight
 *     and colour, crowded so neighbours touch (defeats splitting the word
 *     into single characters);
 *   - bends the whole word through a random wave, so no stroke is straight;
 *   - runs interference curves through the word in the same colours and
 *     weights as the letters, and cuts gaps through it in the background
 *     colour, so neither "keep the dark pixels" nor "keep the thick strokes"
 *     separates the text from the noise;
 *   - lays faint letter fragments and speckle over a shaded background, so a
 *     simple threshold does not give a clean black-and-white image.
 *
 * The character set leaves out pairs people confuse once distorted
 * (O/0/Q/D-ish, I/1, S/5, Z/2, B/8, G/6), and answers are case-insensitive.
 *
 * Randomness is from node:crypto throughout.
 */

const crypto = require('crypto');
const zlib = require('zlib');

const WIDTH = 240;
const HEIGHT = 80;
const LENGTH = 6;
const CHARSET = 'ACDEFHJKLMNPRTUVWXY34679';

// ─── Randomness ─────────────────────────────────────────────────────────────

let pool = Buffer.alloc(0);
let poolAt = 0;
/** A uniform float in [0, 1) from a cryptographic source. */
function rand() {
  if (poolAt + 4 > pool.length) { pool = crypto.randomBytes(16384); poolAt = 0; }
  const v = pool.readUInt32BE(poolAt);
  poolAt += 4;
  return v / 4294967296;
}
const between = (a, b) => a + (b - a) * rand();
const sign = () => (rand() < 0.5 ? -1 : 1);

// ─── The stroke font ────────────────────────────────────────────────────────
// Each glyph is a list of strokes; each stroke a list of [x, y] points in a
// box 10 wide and 14 tall, y pointing down.

/** Points along an ellipse arc, angles in degrees (0 = right, 90 = down). */
function arc(cx, cy, rx, ry, from, to, steps = 14) {
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const a = ((from + (to - from) * (i / steps)) * Math.PI) / 180;
    pts.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
  }
  return pts;
}

const P_BOWL = [[0, 14], [0, 0], [5.5, 0], ...arc(5.5, 3.75, 4.5, 3.75, -90, 90), [0, 7.5]];

const GLYPHS = {
  A: [[[0, 14], [5, 0], [10, 14]], [[2.2, 8.5], [7.8, 8.5]]],
  C: [arc(5.5, 7, 5, 7, -45, -315, 20)],
  D: [[[0, 0], [0, 14]], [[0, 0], [4, 0], ...arc(4, 7, 6, 7, -90, 90, 18), [0, 14]]],
  E: [[[10, 0], [0, 0], [0, 14], [10, 14]], [[0, 7], [7.5, 7]]],
  F: [[[10, 0], [0, 0], [0, 14]], [[0, 7], [7.5, 7]]],
  H: [[[0, 0], [0, 14]], [[10, 0], [10, 14]], [[0, 7], [10, 7]]],
  J: [[[10, 0], [10, 9.5], ...arc(5.5, 9.5, 4.5, 4.5, 0, 180)]],
  K: [[[0, 0], [0, 14]], [[10, 0], [0, 8.5]], [[3.6, 5.8], [10, 14]]],
  L: [[[0, 0], [0, 14], [10, 14]]],
  M: [[[0, 14], [0, 0], [5, 9], [10, 0], [10, 14]]],
  N: [[[0, 14], [0, 0], [10, 14], [10, 0]]],
  P: [P_BOWL],
  R: [P_BOWL, [[5, 7.5], [10, 14]]],
  T: [[[0, 0], [10, 0]], [[5, 0], [5, 14]]],
  U: [[[0, 0], [0, 9], ...arc(5, 9, 5, 5, 180, 0), [10, 0]]],
  V: [[[0, 0], [5, 14], [10, 0]]],
  W: [[[0, 0], [2.5, 14], [5, 4], [7.5, 14], [10, 0]]],
  X: [[[0, 0], [10, 14]], [[10, 0], [0, 14]]],
  Y: [[[0, 0], [5, 7], [10, 0]], [[5, 7], [5, 14]]],
  3: [[...arc(5, 3.6, 4.5, 3.6, -160, 90), ...arc(5, 10.4, 5, 3.6, -90, 160)]],
  4: [[[7.5, 14], [7.5, 0], [0, 10], [10, 10]]],
  6: [[[8.5, 0.3], [1, 8.5]], arc(5, 10, 4.6, 4, 0, 360, 22)],
  7: [[[0, 0], [10, 0], [3.5, 14]]],
  9: [arc(5, 4, 4.6, 4, 0, 360, 22), [[9.4, 5.5], [2.5, 14]]],
};

// ─── Raster ─────────────────────────────────────────────────────────────────

class Canvas {
  constructor(w, h) {
    this.w = w;
    this.h = h;
    this.px = new Float32Array(w * h * 3);
  }

  /** Blend `color` into one pixel with coverage `a` (0–1). */
  blend(x, y, color, a) {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h || a <= 0) return;
    const i = (y * this.w + x) * 3;
    const k = a > 1 ? 1 : a;
    this.px[i] += (color[0] - this.px[i]) * k;
    this.px[i + 1] += (color[1] - this.px[i + 1]) * k;
    this.px[i + 2] += (color[2] - this.px[i + 2]) * k;
  }

  /** An anti-aliased segment of the given half-width. */
  segment(x0, y0, x1, y1, r, color, alpha = 1) {
    const minX = Math.floor(Math.min(x0, x1) - r - 1);
    const maxX = Math.ceil(Math.max(x0, x1) + r + 1);
    const minY = Math.floor(Math.min(y0, y1) - r - 1);
    const maxY = Math.ceil(Math.max(y0, y1) + r + 1);
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len2 = dx * dx + dy * dy || 1e-9;
    for (let y = Math.max(0, minY); y <= Math.min(this.h - 1, maxY); y++) {
      for (let x = Math.max(0, minX); x <= Math.min(this.w - 1, maxX); x++) {
        const px = x + 0.5;
        const py = y + 0.5;
        let t = ((px - x0) * dx + (py - y0) * dy) / len2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const ex = x0 + t * dx - px;
        const ey = y0 + t * dy - py;
        const d = Math.sqrt(ex * ex + ey * ey);
        const cov = r + 0.5 - d;
        if (cov > 0) this.blend(x, y, color, (cov > 1 ? 1 : cov) * alpha);
      }
    }
  }

  /** A polyline, already in canvas space. */
  polyline(points, r, color, alpha = 1) {
    for (let i = 1; i < points.length; i++) {
      const [x0, y0] = points[i - 1];
      const [x1, y1] = points[i];
      this.segment(x0, y0, x1, y1, r, color, alpha);
    }
  }

  png() {
    const rgb = Buffer.alloc(this.w * this.h * 3);
    for (let i = 0; i < rgb.length; i++) {
      const v = Math.round(this.px[i]);
      rgb[i] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
    return encodePng(this.w, this.h, rgb);
  }
}

/** Split a polyline so no piece is longer than `step` pixels. */
function densify(points, step) {
  const out = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const [x0, y0] = points[i - 1];
    const [x1, y1] = points[i];
    const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / step));
    for (let k = 1; k <= n; k++) out.push([x0 + ((x1 - x0) * k) / n, y0 + ((y1 - y0) * k) / n]);
  }
  return out;
}

// ─── PNG ────────────────────────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;   // filter: none
    rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;    // bit depth
  ihdr[9] = 2;    // colour type: RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ─── Colours ────────────────────────────────────────────────────────────────

function hsl(h, s, l) {
  const a = s * Math.min(l, 1 - l);
  const f = (n) => {
    const k = (n + h / 30) % 12;
    return 255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  };
  return [f(0), f(8), f(4)];
}
const inkColour = () => hsl(between(0, 360), between(0.45, 0.8), between(0.16, 0.32));
const paleColour = () => hsl(between(0, 360), between(0.25, 0.6), between(0.84, 0.94));
const midColour = () => hsl(between(0, 360), between(0.2, 0.5), between(0.55, 0.72));

// ─── The picture ────────────────────────────────────────────────────────────

/** A random answer from the character set. */
function randomText(length = LENGTH) {
  let s = '';
  for (let i = 0; i < length; i++) s += CHARSET[crypto.randomInt(CHARSET.length)];
  return s;
}

/** A gentle random curve across the whole width, as a polyline. */
function waveAcross(yMid, amp) {
  const pts = [];
  const len = between(70, 160);
  const phase = between(0, Math.PI * 2);
  const slope = between(-0.12, 0.12);
  const x0 = between(-10, 30);
  const x1 = between(WIDTH - 30, WIDTH + 10);
  for (let x = x0; x <= x1; x += 3) {
    pts.push([x, yMid + slope * (x - WIDTH / 2) + amp * Math.sin((2 * Math.PI * x) / len + phase)]);
  }
  return pts;
}

/**
 * Draw `text` (characters from CHARSET) and return the PNG bytes.
 */
function drawCaptcha(text) {
  const c = new Canvas(WIDTH, HEIGHT);

  // Background: a diagonal shade between two pale colours, with ripples.
  const bgA = paleColour();
  const bgB = paleColour();
  const rip = between(18, 40);
  const ripPhase = between(0, Math.PI * 2);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const t = Math.min(1, Math.max(0, (x + y * 0.6) / (WIDTH + HEIGHT * 0.6)
        + 0.06 * Math.sin(x / rip + ripPhase) * Math.cos(y / (rip * 0.7))));
      const i = (y * WIDTH + x) * 3;
      for (let k = 0; k < 3; k++) c.px[i + k] = bgA[k] + (bgB[k] - bgA[k]) * t;
    }
  }

  // One wave bends everything drawn from here on.
  const wave = {
    ax: between(1.5, 2.8), lx: between(34, 60), px: between(0, Math.PI * 2),
    ay: between(2, 4), ly: between(60, 110), py: between(0, Math.PI * 2),
  };
  const warp = ([x, y]) => [
    x + wave.ax * Math.sin((2 * Math.PI * y) / wave.lx + wave.px),
    y + wave.ay * Math.sin((2 * Math.PI * x) / wave.ly + wave.py),
  ];

  /** Place a glyph's strokes on the canvas, bent by the wave. */
  const place = (glyph, { cx, cy, sx, sy, rot, shear }) => {
    const cos = Math.cos(rot);
    const sin = Math.sin(rot);
    return glyph.map((stroke) => densify(stroke.map(([gx, gy]) => {
      let x = (gx - 5) * sx;
      const y = (gy - 7) * sy;
      x += shear * y;
      return [cx + x * cos - y * sin, cy + x * sin + y * cos];
    }), 2).map(warp));
  };

  // Clutter: faint fragments of real glyphs, so "looks like a letter" is not
  // enough to tell text from background.
  for (let i = 0; i < 10; i++) {
    const g = GLYPHS[CHARSET[crypto.randomInt(CHARSET.length)]];
    const stroke = g[crypto.randomInt(g.length)];
    const strokes = place([stroke], {
      cx: between(0, WIDTH), cy: between(0, HEIGHT),
      sx: between(1.6, 3), sy: between(1.8, 3.2), rot: between(-1.2, 1.2), shear: between(-0.4, 0.4),
    });
    for (const s of strokes) c.polyline(s, between(0.5, 0.9), midColour(), between(0.25, 0.45));
  }

  // The word. Advance is less than a glyph's width, so neighbours touch.
  const advance = between(33, 36);
  let x = (WIDTH - advance * (text.length - 1)) / 2 + between(-6, 6);
  const inks = [];
  for (const ch of text) {
    const ink = inkColour();
    inks.push(ink);
    const strokes = place(GLYPHS[ch], {
      cx: x + between(-2, 2),
      cy: HEIGHT / 2 + between(-5, 5),
      sx: between(2.4, 3.0),
      sy: between(3.0, 3.6),
      rot: between(0.05, 0.3) * sign(),
      shear: between(-0.25, 0.25),
    });
    const r = between(1.6, 2.0);
    for (const s of strokes) c.polyline(s, r, ink, 0.97);
    x += advance + between(-3, 2);
  }

  // Interference drawn in the letters' own inks, through the middle band
  // where the letters are: one a little lighter than a letter stroke, one thin.
  const line = waveAcross(HEIGHT / 2 + between(-12, 12), between(5, 10)).map(warp);
  c.polyline(line, between(0.9, 1.2), inks[crypto.randomInt(inks.length)], 0.9);
  const thin = waveAcross(HEIGHT / 2 + between(-18, 18), between(8, 16)).map(warp);
  c.polyline(thin, between(0.5, 0.7), inks[crypto.randomInt(inks.length)], 0.85);

  // A cut in the background colour, breaking strokes where it crosses them.
  const cut = waveAcross(HEIGHT / 2 + between(-10, 10), between(6, 14)).map(warp);
  c.polyline(cut, between(0.7, 1.0), paleColour(), 0.95);

  // Speckle: dark and light dots everywhere.
  for (let i = 0; i < 380; i++) {
    const dark = rand() < 0.55;
    const col = dark ? inks[crypto.randomInt(inks.length)] : paleColour();
    const px = Math.floor(rand() * WIDTH);
    const py = Math.floor(rand() * HEIGHT);
    c.blend(px, py, col, between(0.5, 0.95));
    if (rand() < 0.3) c.blend(px + 1, py, col, between(0.3, 0.7));
  }

  return c.png();
}

/** A fresh picture: { text, png }. The text is the answer. */
function generateCaptcha() {
  const text = randomText();
  return { text, png: drawCaptcha(text) };
}

module.exports = { generateCaptcha, drawCaptcha, CHARSET, WIDTH, HEIGHT };
