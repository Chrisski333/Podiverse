// Generates the PNG icons of the packages from the app icon renderer/icon.svg (run with Electron: npm run icon):
//   build/icon.png      1024 x 1024, the icon as drawn (Windows and Linux; electron-builder makes the .ico from it)
//   build/icon-mac.png  1024 x 1024 in the layout of macOS icons: the icon 824 px large in the middle with a soft shadow, like the
//                       other icons in the Dock
// Electron draws the SVG in a hidden window (Chromium renders it exactly like the UI does) and returns the pictures as PNG.
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const svg = fs.readFileSync(path.join(ROOT, 'renderer', 'icon.svg'), 'utf8');

// Runs in the hidden window: draws the SVG on a canvas (full size, and in the macOS layout) and returns both as data URLs
const draw = `(async (svg) => {
  const img = new Image();
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  await img.decode();
  const canvas = (fn) => { const c = document.createElement('canvas'); c.width = c.height = 1024; fn(c.getContext('2d')); return c.toDataURL('image/png'); };
  const full = canvas((g) => g.drawImage(img, 0, 0, 1024, 1024));
  const mac = canvas((g) => { g.shadowColor = 'rgba(0,0,0,.3)'; g.shadowBlur = 24; g.shadowOffsetY = 10; g.drawImage(img, 100, 100, 824, 824); });
  return { full, mac };
})`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false });
  await win.loadURL('data:text/html,<!doctype html><meta charset="utf-8">');
  const { full, mac } = await win.webContents.executeJavaScript(`${draw}(${JSON.stringify(svg)})`);
  const save = (file, url) => fs.writeFileSync(path.join(ROOT, 'build', file), Buffer.from(url.split(',')[1], 'base64'));
  save('icon.png', full);
  save('icon-mac.png', mac);
  console.log('build/icon.png and build/icon-mac.png written');
  app.quit();
});
