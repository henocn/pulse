/**
 * Generates the PNG icons of the web app (192 and 512 px) without any dependency.
 * Usage: node scripts/make-icons.ts   (writes into ../frontend)
 * Android needs PNG icons for the app to be installable; the SVG is only a fallback.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

const BG = [0x11, 0x14, 0x18];
const ACCENT = [0x5e, 0xc8, 0xa8];

function mix(bg: number[], fg: number[], alpha: number): number[] {
  return bg.map((v, i) => Math.round(v * (1 - alpha) + (fg[i] as number) * alpha));
}

/** Dark square, a solid disc and two faint rings (the same drawing as icon.svg), anti-aliased by supersampling. */
function render(size: number): Buffer {
  const rows: Buffer[] = [];
  const c = size / 2;
  const SS = 3;
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 3);
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const dx = (x + (sx + 0.5) / SS - c) / size;
          const dy = (y + (sy + 0.5) / SS - c) / size;
          const d = Math.sqrt(dx * dx + dy * dy);
          let px = BG;
          if (d <= 96 / 512) px = ACCENT;
          else if (Math.abs(d - 152 / 512) <= 8 / 512) px = mix(BG, ACCENT, 0.45);
          else if (Math.abs(d - 208 / 512) <= 6 / 512) px = mix(BG, ACCENT, 0.2);
          r += px[0] as number;
          g += px[1] as number;
          b += px[2] as number;
        }
      }
      const n = SS * SS;
      row[1 + x * 3] = Math.round(r / n);
      row[2 + x * 3] = Math.round(g / n);
      row[3 + x * 3] = Math.round(b / n);
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows), { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * Notification badge: Android keeps only the alpha channel of the small icon, so an opaque square
 * shows as a white square. This is the same drawing as a white silhouette on transparency,
 * with a bolder ring so it stays readable at 24 dp.
 */
function renderBadge(size: number): Buffer {
  const rows: Buffer[] = [];
  const c = size / 2;
  const SS = 4;
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 4);
    for (let x = 0; x < size; x++) {
      let covered = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const dx = (x + (sx + 0.5) / SS - c) / size;
          const dy = (y + (sy + 0.5) / SS - c) / size;
          const d = Math.sqrt(dx * dx + dy * dy);
          if (d <= 0.2 || Math.abs(d - 0.37) <= 0.055) covered++;
        }
      }
      row.fill(255, 1 + x * 4, 4 + x * 4);
      row[4 + x * 4] = Math.round((covered / (SS * SS)) * 255);
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows), { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const badge = fileURLToPath(new URL("../../frontend/badge-96.png", import.meta.url));
writeFileSync(badge, renderBadge(96));
console.log(`wrote ${badge}`);

for (const size of [192, 512]) {
  const target = fileURLToPath(new URL(`../../frontend/icon-${size}.png`, import.meta.url));
  writeFileSync(target, render(size));
  console.log(`wrote ${target}`);
}
