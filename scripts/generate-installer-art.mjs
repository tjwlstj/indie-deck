// Original pixel landscape. Keep words in the native wizard for localization.
// Run with Node to regenerate the two 2x, uncompressed 24-bit NSIS bitmaps.
import { readFileSync, writeFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';

const rgb = hex => [hex >> 16, (hex >> 8) & 255, hex & 255];
const mix = (a, b, f) => a.map((v, i) => Math.round(v + (b[i] - v) * Math.max(0, Math.min(f, 1))));

function landscape(sidebar) {
  const w = sidebar ? 164 : 150;
  const h = sidebar ? 314 : 57;
  const sky = rgb(0x151d33);
  const dusk = rgb(0x635597);
  const horizon = rgb(0xffae83);
  const ground = sidebar ? 242 : 48;
  const pixels = Array.from({ length: h }, (_, y) => {
    const t = y / ground;
    const color = t < .76 ? mix(sky, dusk, t ** 2 / .58) : mix(dusk, horizon, (t - .76) / .24);
    return Array(w).fill(color);
  });
  function rect(x, y, width, height, color) {
    for (let j = Math.max(y, 0); j < Math.min(h, y + height); j++) {
      pixels[j].fill(rgb(color), Math.max(x, 0), Math.max(0, x + width));
    }
  }
  // Stable sky, including the same stars on every platform.
  let seed = 239;
  const random = n => {
    seed = (seed * 16807) % 2147483647;
    return Math.floor(n * seed / 2147483647);
  };
  for (let i = 0; i < (sidebar ? 98 : 29); i++) {
    const x = random(w), y = random(ground * .78);
    rect(x, y, 1, 1, 0xaab7e4);
    if (i % 9 === 0) {
      rect(x - 1, y, 3, 1, 0x99dbeb);
      rect(x, y - 2, 1, 5, 0x99dbeb);
      rect(x, y, 1, 1, 0xffffff);
    }
  }
  const moon = sidebar ? 15 : 6;
  for (let y = -moon; y <= moon; y++) {
    for (let x = -moon; x <= moon; x++) {
      if (x*x + y*y <= moon*moon && (x-moon/2)**2 + (y+moon/3)**2 > moon*moon) {
        rect((sidebar ? 124 : 119) + x, (sidebar ? 167 : 17) + y, 1, 1, 0xffe6ad);
      }
    }
  }
  for (let i = 0; i < 3; i++) {
    const color = [0x494579, 0x27365d, 0x141e37][i];
    for (let x = 0; x < w; x++) {
      const wave = Math.abs(((x + i * 38) % 97) - 48) + Math.abs(((x + i * 12) % 37) - 18) / 2;
      const y = Math.floor(ground + (i * 26 - 42 + wave * .85) * (sidebar ? 1 : .26));
      rect(x, y, 1, h, color);
      if (i === 2 && random(7) === 0) {
        const n = (sidebar ? 11 : 4) + random(sidebar ? 30 : 10);
        for (let j = 0; j <= n; j++) {
          const r = Math.floor(j * .18);
          rect(x - r, y - n + j, 2 * r + 1, 1, color);
        }
      }
    }
  }
  // Stacked covers and diagonal glyph from build/icon.svg.
  const scale = sidebar ? 2 : 1;
  const tile = (x, y, a, b, c) => rect((sidebar ? 51 : 52) + x * scale, (sidebar ? 69 : 11) + y * scale, a * scale, b * scale, c);
  for (const [x, y, c] of [[6, 0, 0xf2a55f], [3, 3, 0x5ad7d1], [0, 6, 0x737fa8]]) {
    tile(x + 2, y, 23, 25, c);
    tile(x, y + 2, 27, 21, c);
    tile(x + 1, y + 1, 25, 23, 0x192033);
  }
  for (let i = 0; i < 7; i++) {
    const offset = Math.floor(i * .58);
    tile(i + 6, 17 - offset, 1, 8, 0x5ad7d1);
    tile(i + 14, 12 - offset, 1, 8, 0xf2f5fa);
    tile(i + 14, 22 - offset, 1, 3, 0xf2a55f);
  }
  const stride = Math.ceil(w * 6 / 4) * 4;
  const bmp = Buffer.alloc(54 + stride * h * 2);
  bmp.write('BM');
  for (const [offset, value] of [[2, bmp.length], [10, 54], [14, 40], [18, w*2], [22, h*2], [34, bmp.length - 54]]) {
    bmp.writeUInt32LE(value, offset);
  }
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  for (let y = 0; y < h * 2; y++) {
    for (let x = 0; x < w * 2; x++) {
      const pixel = pixels[y >> 1][x >> 1];
      const [r, g, b] = sidebar ? pixel : mix(sky, pixel, x / 88);
      bmp.set([b, g, r], 54 + (h * 2 - 1 - y) * stride + x * 3);
    }
  }
  return bmp;
}

for (const section of ['Header', 'Sidebar']) {
  const path = new URL('../build/installer' + section + '.bmp', import.meta.url);
  const bmp = landscape(section === 'Sidebar');
  if (process.argv.includes('--check')) assert.ok(readFileSync(path).equals(bmp), 'Regenerate ' + path.pathname);
  else writeFileSync(path, bmp);
}
