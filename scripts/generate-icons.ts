/**
 * Official Catppuccin extension icon generator.
 *
 * Emits:
 * - `public/icons/icon.svg` — compact official Catppuccin Pepperjack vector logo
 *   (exact paths from `catppuccin/website` + exact Macchiato colors matching
 *   `catppuccin/catppuccin/assets/logos/exports/1544x1544_circle.png`).
 * - `public/icons/icon-{16,32,48,128}.png` — crisp RGBA PNG icons downsampled with
 *   premultiplied-alpha Lanczos-3 filtering (zero halo fringes, razor-sharp at 16px).
 *
 * Usage:
 *   tsx scripts/generate-icons.ts [--source=/path/to/1544x1544_circle.png]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const ICON_SIZES = [16, 32, 48, 128] as const;
const OUT_DIR = path.resolve(process.cwd(), 'public/icons');

interface RgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/**
 * Exact official Catppuccin Pepperjack logo SVG (viewBox 0 0 1042 1042)
 * using exact Macchiato brand colors from `1544x1544_circle.png`.
 */
export function buildOfficialCatppuccinSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1042 1042" role="img" aria-label="Catppuccin">
  <defs>
    <clipPath id="ctp-circle">
      <circle cx="520.833" cy="520.833" r="520.833" />
    </clipPath>
  </defs>
  <g clip-path="url(#ctp-circle)">
    <rect width="1042" height="1042" fill="#c6a0f6" />
    <polygon points="0,0 1528,0 0,1528" fill="#7dc4e4" />
    <polygon points="0,0 1283.526,0 0,1283.526" fill="#a6da95" />
    <polygon points="0,0 1039.053,0 0,1039.053" fill="#eed49f" />
    <polygon points="0,0 794.58,0 0,794.58" fill="#f5a97f" />
    <polygon points="0,0 550.107,0 0,550.107" fill="#ed8796" />
    <path fill="#24273a" d="M269.674,977.131C277.459,917.643 288.971,865.594 304.253,820.942C230.693,783.22 176.311,719.788 163.638,628.187C152.587,548.35 170.863,455.283 218.463,389.317C206.77,345.051 190.821,259.827 202.438,211.44C205.5,198.683 217.086,190.138 230.218,190.947C292.238,194.792 342.533,219.1 383.109,266.19C459.454,237.793 556.31,238.25 619.339,256.653C652.324,210.83 691.445,186.095 743.348,173.414C755.547,170.423 767.822,175.993 773.592,187.117C796.857,232.01 799.322,295.076 787.46,347.476C937.257,492.043 898.963,702.56 732.756,802.631C744.947,862.032 751.721,923.505 753.048,987.084C683.119,1022.01 604.253,1041.67 520.833,1041.67C429.796,1041.67 344.182,1018.26 269.674,977.131Z" />
    <path fill="#cad3f5" d="M694.109,394.75C729.358,392.628 759.725,416.083 769.077,448.295C770.011,451.53 768.71,454.81 765.801,456.489C762.878,458.167 759.297,457.695 756.893,455.299C741.221,439.704 719.486,430.594 696.267,431.784C673.247,432.959 653.349,443.991 640.232,460.563C638.273,463.05 634.967,463.828 632.059,462.47C629.15,461.113 627.575,458.061 628.095,454.825C633.191,422.918 659.41,396.84 694.109,394.75ZM465.102,400.273C485.122,399.037 503.872,405.492 518.949,417.166C534.162,428.945 545.672,445.991 551.03,465.644C552.101,469.612 550.57,473.641 547.219,475.67C543.867,477.684 539.764,477.058 537.025,474.144C519.071,455.085 494.168,443.899 467.566,445.258C441.348,446.601 418.695,459.922 403.849,479.912C401.583,482.994 397.864,483.895 394.573,482.216C391.283,480.538 389.431,476.799 389.997,472.953C392.828,453.635 401.72,436.134 414.7,423.162C427.787,410.086 445.235,401.509 465.102,400.273ZM616.325,520.594C627.084,519.907 637.523,519.236 647.609,518.609C650.946,518.411 654.192,521.158 655.859,525.552C657.528,529.947 657.191,534.738 655.048,537.988C641.626,558.345 633.053,568.446 623.121,569.682C612.88,570.949 600.82,562.708 579.055,545.527C575.136,542.459 572.947,537.118 573.437,531.885C573.896,526.636 577.004,523.096 581.274,522.82C593.366,522.042 605.059,521.31 616.325,520.594ZM623.304,594.31C625.844,590.892 629.809,590.175 633.191,592.48C643.921,599.895 653.211,602.52 661.156,600.735C668.931,598.965 677.257,597.256 683.808,587.017C694.017,571.086 696.848,581.157 691.691,593.96C688.507,601.819 682.476,611.02 674.058,617.123C665.426,623.364 653.961,626.584 639.85,621.656C634.937,619.946 629.993,621.076 625.768,624.89C615.942,633.756 604.034,638.715 591.667,638.914C578.733,639.127 564.958,634.198 552.438,622.876C538.556,610.318 538.632,596.523 561.192,610.47C574.402,618.68 585.896,616.284 595.937,614.346C605.718,612.423 614.809,605.74 623.304,594.31Z" />
    <path fill="#ee99a0" d="M616.661,875.066C606.238,896.597 580.891,913.993 558.973,915.777C556.585,915.961 554.443,914.847 553.249,912.772C535.801,882.467 533.903,849.11 539.703,821.064C540.055,819.37 540.989,818.042 542.474,817.141C543.973,816.241 545.58,816.013 547.249,816.485C576.835,824.772 599.227,835.376 614.427,848.301C624.957,834.476 639.483,824.909 658.018,819.629C661.186,818.729 664.492,820.53 665.456,823.658C672.237,845.845 674.073,869.664 668.273,891.134C667.43,894.246 663.344,896.75 659.395,895.712C644.028,891.699 628.125,884.008 616.661,875.066Z" />
  </g>
</svg>
`;
}

// ---------------------------------------------------------------------------
// Minimal RFC 2083 PNG Codec (RGBA 8-bit, zlib deflate/inflate)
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
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // Filter: None
    raw.set(pixels.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function decodePngRgba(buf: Buffer): RgbaImage {
  if (
    buf.length < 24 ||
    buf[0] !== 137 ||
    buf[1] !== 80 ||
    buf[2] !== 78 ||
    buf[3] !== 71
  ) {
    throw new Error('Invalid PNG header');
  }

  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idats: Buffer[] = [];

  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
    } else if (type === 'IDAT') {
      idats.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }

  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(
      `Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType})`,
    );
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idats));
  const unpacked = new Uint8Array(height * stride);

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;

    for (let i = 0; i < stride; i++) {
      const x = raw[srcRow + i]!;
      const a = i >= bpp ? unpacked[dstRow + i - bpp]! : 0;
      const b = y > 0 ? unpacked[dstRow - stride + i]! : 0;
      const c = y > 0 && i >= bpp ? unpacked[dstRow - stride + i - bpp]! : 0;

      let val = x;
      if (filter === 1) val = (x + a) & 255;
      else if (filter === 2) val = (x + b) & 255;
      else if (filter === 3) val = (x + ((a + b) >> 1)) & 255;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        val = (x + pr) & 255;
      }
      unpacked[dstRow + i] = val;
    }
  }

  if (colorType === 6) {
    return { width, height, data: unpacked };
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < unpacked.length; i += 3, j += 4) {
    rgba[j] = unpacked[i]!;
    rgba[j + 1] = unpacked[i + 1]!;
    rgba[j + 2] = unpacked[i + 2]!;
    rgba[j + 3] = 255;
  }
  return { width, height, data: rgba };
}

// ---------------------------------------------------------------------------
// Two-Pass Separable Premultiplied-Alpha Lanczos-3 Resampler
// ---------------------------------------------------------------------------

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

function sinc(x: number): number {
  if (x === 0) return 1;
  const px = Math.PI * x;
  return Math.sin(px) / px;
}

function lanczos3(x: number): number {
  const ax = Math.abs(x);
  if (ax >= 3) return 0;
  return sinc(ax) * sinc(ax / 3);
}

function downsampleRgbaLanczos(src: RgbaImage, dstW: number, dstH: number): RgbaImage {
  const srcW = src.width;
  const srcH = src.height;

  // Convert to premultiplied linear-ish float RGBA so alpha edges never get dark fringes
  const premul = new Float64Array(srcW * srcH * 4);
  for (let i = 0; i < src.data.length; i += 4) {
    const a = src.data[i + 3]! / 255;
    premul[i] = src.data[i]! * a;
    premul[i + 1] = src.data[i + 1]! * a;
    premul[i + 2] = src.data[i + 2]! * a;
    premul[i + 3] = a * 255;
  }

  // Pass 1: Horizontal resize (srcW x srcH -> dstW x srcH)
  const scaleX = srcW / dstW;
  const supportX = 3 * Math.max(1, scaleX);
  const horiz = new Float64Array(dstW * srcH * 4);

  for (let dx = 0; dx < dstW; dx++) {
    const center = (dx + 0.5) * scaleX - 0.5;
    const left = Math.max(0, Math.floor(center - supportX));
    const right = Math.min(srcW - 1, Math.ceil(center + supportX));

    const weights: number[] = [];
    let weightSum = 0;
    for (let sx = left; sx <= right; sx++) {
      const w = lanczos3((sx - center) / Math.max(1, scaleX));
      weights.push(w);
      weightSum += w;
    }

    for (let y = 0; y < srcH; y++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      const srcRow = y * srcW * 4;
      for (let sx = left, k = 0; sx <= right; sx++, k++) {
        const w = weights[k]! / weightSum;
        const off = srcRow + sx * 4;
        r += premul[off]! * w;
        g += premul[off + 1]! * w;
        b += premul[off + 2]! * w;
        a += premul[off + 3]! * w;
      }
      const dstOff = (y * dstW + dx) * 4;
      horiz[dstOff] = r;
      horiz[dstOff + 1] = g;
      horiz[dstOff + 2] = b;
      horiz[dstOff + 3] = a;
    }
  }

  // Pass 2: Vertical resize (dstW x srcH -> dstW x dstH)
  const scaleY = srcH / dstH;
  const supportY = 3 * Math.max(1, scaleY);
  const out = new Uint8Array(dstW * dstH * 4);

  for (let dy = 0; dy < dstH; dy++) {
    const center = (dy + 0.5) * scaleY - 0.5;
    const top = Math.max(0, Math.floor(center - supportY));
    const bottom = Math.min(srcH - 1, Math.ceil(center + supportY));

    const weights: number[] = [];
    let weightSum = 0;
    for (let sy = top; sy <= bottom; sy++) {
      const w = lanczos3((sy - center) / Math.max(1, scaleY));
      weights.push(w);
      weightSum += w;
    }

    for (let x = 0; x < dstW; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = top, k = 0; sy <= bottom; sy++, k++) {
        const w = weights[k]! / weightSum;
        const off = (sy * dstW + x) * 4;
        r += horiz[off]! * w;
        g += horiz[off + 1]! * w;
        b += horiz[off + 2]! * w;
        a += horiz[off + 3]! * w;
      }
      const dstOff = (dy * dstW + x) * 4;
      const clampedA = Math.max(0, Math.min(255, a));
      if (clampedA > 0.5) {
        const invA = 255 / clampedA;
        out[dstOff] = clampByte(r * invA);
        out[dstOff + 1] = clampByte(g * invA);
        out[dstOff + 2] = clampByte(b * invA);
        out[dstOff + 3] = clampByte(clampedA);
      }
    }
  }

  return { width: dstW, height: dstH, data: out };
}

/**
 * Rasterize `icon.svg` into a high-res master PNG when no `--source` PNG is provided,
 * trying macOS `qlmanage` or `rsvg-convert`, or falling back to existing `icon-128.png`.
 */
function resolveMasterPng(svgPath: string, explicitSource?: string): RgbaImage {
  if (explicitSource) {
    return decodePngRgba(fs.readFileSync(explicitSource));
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctp-icon-'));
  try {
    try {
      const outPng = path.join(tmpDir, 'master.png');
      execFileSync('rsvg-convert', ['-w', '1024', '-h', '1024', svgPath, '-o', outPng], {
        stdio: 'ignore',
      });
      if (fs.existsSync(outPng)) {
        return decodePngRgba(fs.readFileSync(outPng));
      }
    } catch {
      // rsvg-convert not installed; try macOS QuickLook
    }

    try {
      execFileSync('qlmanage', ['-t', '-s', '1024', '-o', tmpDir, svgPath], {
        stdio: 'ignore',
      });
      const qlPng = path.join(tmpDir, `${path.basename(svgPath)}.png`);
      if (fs.existsSync(qlPng)) {
        return decodePngRgba(fs.readFileSync(qlPng));
      }
    } catch {
      // qlmanage unavailable
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const existing128 = path.join(OUT_DIR, 'icon-128.png');
  if (fs.existsSync(existing128)) {
    return decodePngRgba(fs.readFileSync(existing128));
  }

  throw new Error(
    'Unable to rasterize SVG automatically; pass --source=/path/to/1544x1544_circle.png',
  );
}

function main(): void {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const sourceArg = process.argv
    .slice(2)
    .find((a) => a.startsWith('--source='))
    ?.slice('--source='.length);

  const svgPath = path.join(OUT_DIR, 'icon.svg');
  const svgContent = buildOfficialCatppuccinSvg();
  fs.writeFileSync(svgPath, svgContent, 'utf8');
  console.log(
    `Generated ${path.relative(process.cwd(), svgPath)} (${Buffer.byteLength(svgContent, 'utf8')} bytes)`,
  );

  const master = resolveMasterPng(svgPath, sourceArg);
  console.log(`Source master PNG: ${master.width}x${master.height}`);

  for (const size of ICON_SIZES) {
    const resized =
      master.width === size && master.height === size
        ? master
        : downsampleRgbaLanczos(master, size, size);
    const pngPath = path.join(OUT_DIR, `icon-${size}.png`);
    const buf = encodePngRgba(resized.width, resized.height, resized.data);
    fs.writeFileSync(pngPath, buf);
    console.log(
      `Generated ${path.relative(process.cwd(), pngPath)} (${buf.length} bytes)`,
    );
  }
}

main();
