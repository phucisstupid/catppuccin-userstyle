/**
 * Zero-dependency Catppuccin extension icon generator.
 * Renders a crisp 4x supersampled anti-aliased Catppuccin cat-emblem icon at
 * 16, 32, 48, and 128 px (valid RGBA PNGs) plus a matching vector SVG.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ICON_SIZES = [16, 32, 48, 128] as const;
const OUT_DIR = path.resolve(process.cwd(), 'public/icons');

type RGBA = [number, number, number, number];

// Official Catppuccin Mocha palette tones for the brand icon
const C_BASE: RGBA = [0x1e, 0x1e, 0x2e, 255];
const C_MANTLE: RGBA = [0x18, 0x18, 0x25, 255];
const C_CRUST: RGBA = [0x11, 0x11, 0x1b, 255];
const C_SURFACE1: RGBA = [0x45, 0x47, 0x5a, 255];
const C_MAUVE: RGBA = [0xcb, 0xa6, 0xf7, 255];
const C_LAVENDER: RGBA = [0xb4, 0xbe, 0xfe, 255];
const C_PINK: RGBA = [0xf5, 0xc2, 0xe7, 255];
const C_PEACH: RGBA = [0xfa, 0xb3, 0x87, 255];
const C_TEAL: RGBA = [0x94, 0xe2, 0xd5, 255];
const C_BLUE: RGBA = [0x89, 0xb4, 0xfa, 255];

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function mixColor(a: RGBA, b: RGBA, t: number): RGBA {
  const k = clamp(t, 0, 1);
  return [
    mix(a[0], b[0], k),
    mix(a[1], b[1], k),
    mix(a[2], b[2], k),
    mix(a[3], b[3], k),
  ];
}

function blendOver(dst: RGBA, src: RGBA, alphaScale = 1): RGBA {
  const sa = clamp((src[3] / 255) * alphaScale, 0, 1);
  if (sa <= 0) return dst;
  const da = dst[3] / 255;
  const outA = sa + da * (1 - sa);
  if (outA <= 0) return [0, 0, 0, 0];
  return [
    (src[0] * sa + dst[0] * da * (1 - sa)) / outA,
    (src[1] * sa + dst[1] * da * (1 - sa)) / outA,
    (src[2] * sa + dst[2] * da * (1 - sa)) / outA,
    outA * 255,
  ];
}

// Signed distance to a rounded box centered at (0, 0) with half-extents (bx, by) and corner radius r
function sdRoundedBox(
  px: number,
  py: number,
  bx: number,
  by: number,
  r: number,
): number {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return (
    Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
    Math.min(Math.max(qx, qy), 0) -
    r
  );
}

// Signed distance to an ellipse approximation
function sdEllipse(
  px: number,
  py: number,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
): number {
  const dx = (px - cx) / rx;
  const dy = (py - cy) / ry;
  return (Math.hypot(dx, dy) - 1) * Math.min(rx, ry);
}

// Signed distance to a triangle (a, b, c)
function sdTriangle(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): number {
  const e0x = bx - ax;
  const e0y = by - ay;
  const e1x = cx - bx;
  const e1y = cy - by;
  const e2x = ax - cx;
  const e2y = ay - cy;

  const v0x = px - ax;
  const v0y = py - ay;
  const v1x = px - bx;
  const v1y = py - by;
  const v2x = px - cx;
  const v2y = py - cy;

  const t0 = clamp((v0x * e0x + v0y * e0y) / (e0x * e0x + e0y * e0y), 0, 1);
  const t1 = clamp((v1x * e1x + v1y * e1y) / (e1x * e1x + e1y * e1y), 0, 1);
  const t2 = clamp((v2x * e2x + v2y * e2y) / (e2x * e2x + e2y * e2y), 0, 1);

  const pq0x = v0x - e0x * t0;
  const pq0y = v0y - e0y * t0;
  const pq1x = v1x - e1x * t1;
  const pq1y = v1y - e1y * t1;
  const pq2x = v2x - e2x * t2;
  const pq2y = v2y - e2y * t2;

  const s = Math.sign(e0x * e2y - e0y * e2x) || 1;
  const d0 = pq0x * pq0x + pq0y * pq0y;
  const d1 = pq1x * pq1x + pq1y * pq1y;
  const d2 = pq2x * pq2x + pq2y * pq2y;

  const s0 = s * (v0x * e0y - v0y * e0x);
  const s1 = s * (v1x * e1y - v1y * e1x);
  const s2 = s * (v2x * e2y - v2y * e2x);

  const minD = Math.min(d0, d1, d2);
  const minS = Math.min(s0, s1, s2);
  return -Math.sqrt(minD) * (minS >= 0 ? 1 : -1);
}

// Smooth union for organic rounded ears joining the cat head
function smin(a: number, b: number, k: number): number {
  const h = clamp(0.5 + (0.5 * (b - a)) / k, 0, 1);
  return mix(b, a, h) - k * h * (1 - h);
}

function sdSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay), 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function coverageFromSdf(dist: number, aaWidth: number): number {
  return clamp(0.5 - dist / aaWidth, 0, 1);
}

/**
 * Evaluate the Catppuccin emblem color at normalized coordinates `u, v` in `[-1, 1]`.
 */
function sampleIcon(u: number, v: number, pixelSize: number): RGBA {
  const aa = pixelSize * 1.15;
  let color: RGBA = [0, 0, 0, 0];

  // 1. Rounded squircle badge background (Mocha gradient base -> mantle)
  const bgDist = sdRoundedBox(u, v, 0.9, 0.9, 0.34);
  const bgAlpha = coverageFromSdf(bgDist, aa);
  if (bgAlpha > 0) {
    const gradT = clamp((v + 0.9) / 1.8, 0, 1);
    const bgColor = mixColor(C_BASE, C_MANTLE, gradT);
    color = blendOver(color, bgColor, bgAlpha);

    // Subtle crisp inner border stroke
    const borderDist = Math.abs(bgDist + 0.032) - 0.024;
    const borderAlpha = coverageFromSdf(borderDist, aa) * bgAlpha;
    if (borderAlpha > 0) {
      const borderTint = mixColor(C_SURFACE1, C_MAUVE, 0.22);
      color = blendOver(color, borderTint, borderAlpha * 0.85);
    }
  } else {
    return color;
  }

  // 2. Stylized Catppuccin cat silhouette (head + left ear + right ear)
  const head = sdEllipse(u, v, 0, 0.09, 0.52, 0.43);
  const leftEar =
    sdTriangle(u, v, -0.45, -0.02, -0.41, -0.56, -0.06, -0.25) - 0.055;
  const rightEar =
    sdTriangle(u, v, 0.45, -0.02, 0.41, -0.56, 0.06, -0.25) - 0.055;

  const catSdf = smin(head, Math.min(leftEar, rightEar), 0.09);
  const catAlpha = coverageFromSdf(catSdf, aa);
  if (catAlpha > 0) {
    // Signature Mauve -> Lavender diagonal pastel gradient
    const t = clamp((u + v + 1.0) * 0.5, 0, 1);
    const catFill = mixColor(C_LAVENDER, C_MAUVE, t);
    color = blendOver(color, catFill, catAlpha);

    // Soft pink inner ears
    const innerLeft =
      sdTriangle(u, v, -0.37, -0.1, -0.35, -0.44, -0.15, -0.24) - 0.025;
    const innerRight =
      sdTriangle(u, v, 0.37, -0.1, 0.35, -0.44, 0.15, -0.24) - 0.025;
    const innerEarAlpha = coverageFromSdf(Math.min(innerLeft, innerRight), aa);
    if (innerEarAlpha > 0) {
      color = blendOver(color, C_PINK, innerEarAlpha * 0.88);
    }

    // Calm expressive cat eyes in Crust
    const leftEye = sdEllipse(u, v, -0.19, 0.06, 0.075, 0.085);
    const rightEye = sdEllipse(u, v, 0.19, 0.06, 0.075, 0.085);
    const eyeAlpha = coverageFromSdf(Math.min(leftEye, rightEye), aa);
    if (eyeAlpha > 0) {
      color = blendOver(color, C_CRUST, eyeAlpha);
    }

    // Tiny glossy highlights on eyes (visible nicely at 32px+)
    if (pixelSize <= 0.07) {
      const glintL = Math.hypot(u - -0.215, v - 0.03) - 0.024;
      const glintR = Math.hypot(u - 0.165, v - 0.03) - 0.024;
      const glintAlpha = coverageFromSdf(Math.min(glintL, glintR), aa);
      if (glintAlpha > 0) {
        color = blendOver(color, C_LAVENDER, glintAlpha * 0.9);
      }
    }

    // Cute tiny cat nose + calm smile
    const nose = sdTriangle(u, v, -0.055, 0.17, 0.055, 0.17, 0, 0.24) - 0.014;
    const noseAlpha = coverageFromSdf(nose, aa);
    if (noseAlpha > 0) {
      color = blendOver(color, C_CRUST, noseAlpha * 0.95);
    }

    const smileL = sdSegment(u, v, 0, 0.24, -0.085, 0.295) - 0.024;
    const smileR = sdSegment(u, v, 0, 0.24, 0.085, 0.295) - 0.024;
    const smileAlpha = coverageFromSdf(Math.min(smileL, smileR), aa);
    if (smileAlpha > 0) {
      color = blendOver(color, C_CRUST, smileAlpha * 0.9);
    }
  }

  // 3. Four subtle pastel flavor dots along the bottom bar (Latte/Peach, Frappé/Blue, Macchiato/Teal, Mocha/Mauve)
  const dots: readonly [number, RGBA][] = [
    [-0.36, C_PEACH],
    [-0.12, C_TEAL],
    [0.12, C_BLUE],
    [0.36, C_PINK],
  ];
  const dotR = pixelSize > 0.08 ? 0.085 : 0.068;
  for (const [dx, dotColor] of dots) {
    const dotDist = Math.hypot(u - dx, v - 0.68) - dotR;
    const dotAlpha = coverageFromSdf(dotDist, aa) * bgAlpha;
    if (dotAlpha > 0) {
      color = blendOver(color, dotColor, dotAlpha);
    }
  }

  return color;
}

// ---------------------------------------------------------------------------
// Minimal RFC 2083 PNG Encoder (RGBA 8-bit, zlib deflate)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);

  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);

  return Buffer.concat([lenBuf, typeBytes, data, crcBuf]);
}

function encodePngRgba(width: number, height: number, pixels: Uint8Array): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  // Prepend filter byte 0 (None) to each scanline
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    pixels.subarray(y * stride, (y + 1) * stride).forEach((val, idx) => {
      raw[rowStart + 1 + idx] = val;
    });
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function renderIconPng(size: number): Buffer {
  const pixels = new Uint8Array(size * size * 4);
  const samples = size <= 32 ? 4 : 3;
  const pixelSize = 2 / size;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const u = ((x + (sx + 0.5) / samples) / size) * 2 - 1;
          const v = ((y + (sy + 0.5) / samples) / size) * 2 - 1;
          const c = sampleIcon(u, v, pixelSize);
          const alpha = c[3] / 255;
          r += c[0] * alpha;
          g += c[1] * alpha;
          b += c[2] * alpha;
          a += alpha;
        }
      }

      const total = samples * samples;
      const outA = a / total;
      const offset = (y * size + x) * 4;
      if (outA > 1e-6) {
        pixels[offset] = Math.round(clamp(r / a, 0, 255));
        pixels[offset + 1] = Math.round(clamp(g / a, 0, 255));
        pixels[offset + 2] = Math.round(clamp(b / a, 0, 255));
        pixels[offset + 3] = Math.round(clamp(outA * 255, 0, 255));
      }
    }
  }

  return encodePngRgba(size, size, pixels);
}

function buildSvgIcon(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128" role="img" aria-label="Catppuccin Web Theme">
  <defs>
    <linearGradient id="ctp-bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#1e1e2e" />
      <stop offset="100%" stop-color="#181825" />
    </linearGradient>
    <linearGradient id="ctp-cat" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#b4befe" />
      <stop offset="100%" stop-color="#cba6f7" />
    </linearGradient>
  </defs>
  <rect x="6" y="6" width="116" height="116" rx="28" fill="url(#ctp-bg)" stroke="#625b7e" stroke-width="3" />
  <g fill="url(#ctp-cat)">
    <path d="M35 62 L38 28 Q39 23 44 26 L60 44 Q64 43 68 44 L84 26 Q89 23 90 28 L93 62 A33 27 0 1 1 35 62 Z" />
  </g>
  <path d="M41 56 L43 36 L55 48 Z" fill="#f5c2e7" opacity="0.9" />
  <path d="M87 56 L85 36 L73 48 Z" fill="#f5c2e7" opacity="0.9" />
  <ellipse cx="52" cy="68" rx="4.8" ry="5.4" fill="#11111b" />
  <ellipse cx="76" cy="68" rx="4.8" ry="5.4" fill="#11111b" />
  <circle cx="50.4" cy="66" r="1.5" fill="#b4befe" />
  <circle cx="74.4" cy="66" r="1.5" fill="#b4befe" />
  <path d="M60.5 75 L67.5 75 L64 79.5 Z" fill="#11111b" />
  <path d="M58.5 82.5 L64 79 L69.5 82.5" fill="none" stroke="#11111b" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" />
  <circle cx="41" cy="107.5" r="4.4" fill="#fab387" />
  <circle cx="56.3" cy="107.5" r="4.4" fill="#94e2d5" />
  <circle cx="71.7" cy="107.5" r="4.4" fill="#89b4fa" />
  <circle cx="87" cy="107.5" r="4.4" fill="#f5c2e7" />
</svg>
`;
}

function main(): void {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const svgPath = path.join(OUT_DIR, 'icon.svg');
  fs.writeFileSync(svgPath, buildSvgIcon(), 'utf8');
  console.log(`Generated ${path.relative(process.cwd(), svgPath)}`);

  for (const size of ICON_SIZES) {
    const pngPath = path.join(OUT_DIR, `icon-${size}.png`);
    const buf = renderIconPng(size);
    fs.writeFileSync(pngPath, buf);
    console.log(
      `Generated ${path.relative(process.cwd(), pngPath)} (${buf.length} bytes)`,
    );
  }
}

main();
