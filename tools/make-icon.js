// Generates build/icon.png (512x512) without dependencies.
// Motif: the letter "P" made of a circle (sound source) and a stem on the left (reaching up only to the middle of the circle),
// with sound waves radiating from the circle. Color gradient teal -> deep blue.
const zlib = require('zlib'), fs = require('fs');
// N = edge length in pixels, SS = supersampling per direction (4x4 sample points per pixel -> smooth edges)
const N = 512, SS = 4;
const CX = 190, CY = 205, R = 78;                       // circle
const SW = 40, STEM_X = CX - R + SW / 2, STEM_Y0 = CY, STEM_Y1 = 400; // stem: its top is level with the middle of the circle
const WAVES = [[118, 1], [164, 0.8], [210, 0.58]];       // [radius, opacity]
const WAVE_W = 22, WAVE_A = 42 * Math.PI / 180;
const C1 = [24, 196, 178], C2 = [9, 70, 122];            // gradient

// Opacity (0..1) of the white symbol at a point: circle, stem (flat top, round bottom) and the sound waves (circular arcs with round ends)
function glyph(x, y) {
  let g = 0;
  if (Math.hypot(x - CX, y - CY) <= R) g = 1;
  // stem with a round bottom and a flat top at the middle of the circle
  const r = SW / 2;
  if (y >= STEM_Y0 && y <= STEM_Y1 - r && Math.abs(x - STEM_X) <= r) g = 1;
  if (Math.hypot(x - STEM_X, y - (STEM_Y1 - r)) <= r) g = 1;
  // sound waves to the right of the circle
  const d = Math.hypot(x - CX, y - CY), ang = Math.atan2(y - CY, x - CX);
  for (const [wr, al] of WAVES) {
    let hit = Math.abs(d - wr) <= WAVE_W / 2 && Math.abs(ang) <= WAVE_A;
    for (const s of [-1, 1]) if (Math.hypot(x - (CX + wr * Math.cos(WAVE_A)), y - (CY + s * wr * Math.sin(WAVE_A))) <= WAVE_W / 2) hit = true;
    if (hit) g = Math.max(g, al);
  }
  return g;
}
// Is the point inside the icon's rounded square?
function bg(x, y) {
  const qx = Math.abs(x - N / 2) - (N / 2 - 100), qy = Math.abs(y - N / 2) - (N / 2 - 100);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - 100 <= 0;
}
// Pixel buffer (RGBA). For each pixel the sample points are averaged: background gradient, symbol on top; the opacity is the share inside the square.
const px = Buffer.alloc(N * N * 4);
for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
  let a = 0, r = 0, g = 0, b = 0;
  for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
    const fx = x + (sx + 0.5) / SS, fy = y + (sy + 0.5) / SS;
    if (!bg(fx, fy)) continue;
    const t = Math.min(1, Math.max(0, (fx * 0.45 + fy * 0.9) / (N * 1.35)));
    const w = glyph(fx, fy);
    a += 1;
    r += (C1[0] + (C2[0] - C1[0]) * t) * (1 - w) + 255 * w;
    g += (C1[1] + (C2[1] - C1[1]) * t) * (1 - w) + 255 * w;
    b += (C1[2] + (C2[2] - C1[2]) * t) * (1 - w) + 255 * w;
  }
  const i = (y * N + x) * 4;
  if (a) { px[i] = Math.round(r / a); px[i + 1] = Math.round(g / a); px[i + 2] = Math.round(b / a); }
  px[i + 3] = Math.round((a / (SS * SS)) * 255);
}
// Raw PNG data: every row starts with filter type 0 (no filter)
const raw = Buffer.alloc((N * 4 + 1) * N);
for (let y = 0; y < N; y++) { raw[y * (N * 4 + 1)] = 0; px.copy(raw, y * (N * 4 + 1) + 1, y * N * 4, (y + 1) * N * 4); }
// CRC32 checksums for the PNG chunks
const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b) => { let c = 0xffffffff; for (const v of b) c = crcT[(c ^ v) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
// Builds a PNG chunk: length, type, data, checksum
const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
// PNG header: width, height, 8 bits per channel, color type 6 (RGBA)
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(N, 0); ihdr.writeUInt32BE(N, 4); ihdr[8] = 8; ihdr[9] = 6;
fs.mkdirSync(__dirname + '/../build', { recursive: true });
// Write PNG signature + header + compressed image data + end to build/icon.png
fs.writeFileSync(__dirname + '/../build/icon.png', Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
