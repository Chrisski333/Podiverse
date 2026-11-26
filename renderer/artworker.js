'use strict';
// Background thread (Web Worker) of the UI that resizes covers for the cover cache (see resizeArt in main.js): decodes the image with
// the browser engine's own decoders (JPEG, PNG, WebP, AVIF, ...), scales it to 480 pixels width and encodes it as JPEG (quality 0.82).
// Transparent areas become white (JPEG has no transparency). Message in: { id, data } (image bytes); message out: { id, data } with the
// JPEG bytes, or data = null if the image is not wider than 480 pixels (it is stored as it is) or cannot be decoded.
const MAX_W = 480;
self.onmessage = async ({ data: { id, data } }) => {
  let out = null;
  try {
    const bmp = await createImageBitmap(new Blob([data]));
    if (bmp.width > MAX_W) {
      const w = MAX_W, h = Math.max(1, Math.round((bmp.height * MAX_W) / bmp.width));
      const canvas = new OffscreenCanvas(w, h);
      const g = canvas.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
      g.imageSmoothingQuality = 'high';
      g.drawImage(bmp, 0, 0, w, h);
      out = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.82 })).arrayBuffer());
    }
    bmp.close();
  } catch { out = null; }
  self.postMessage({ id, data: out }, out ? [out.buffer] : []);
};
