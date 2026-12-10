// Podiverse - main process (Electron "main" process).
// Responsibilities of this file:
//   * create the window and provide the custom protocols (podiverse-media://, podiverse-art://)
//   * open the database (SQLite, see db.js) and answer all requests from the UI (IPC)
//   * load, parse (in worker threads) and store podcast feeds; subscriptions, downloads, statistics, OPML
//   * manage the settings (settings.json)
// The UI (renderer/) has no direct access to files or Node APIs: it talks to this process exclusively
// through the interface exposed in preload.js.
'use strict';
// Electron modules: app (lifecycle), BrowserWindow (windows), ipcMain (requests from the UI), protocol (custom URL schemes),
// net (networking with the Chromium stack), shell (system functions), dialog (file dialogs), nativeImage (image processing), Menu, nativeTheme (light/dark)
const { app, BrowserWindow, ipcMain, protocol, net, shell, dialog, nativeImage, Menu, nativeTheme, powerSaveBlocker, utilityProcess, safeStorage } = require('electron');
// Node standard modules: paths, file system, hashes, streams and worker threads
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const { execFile } = require('child_process');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { Worker } = require('worker_threads');
// Own database module (schema, queries for episode lists)
const DB = require('./db');
const Home = require('./home');
const Feeds = require('./feeds');
const Extras = require('./extras');
const PodcastIndex = require('./podcastindex');
const { connectionKind } = require('./netkind');

// Register the custom URL schemes (must happen before the 'ready' event):
//   podiverse-media://  serves downloaded episodes (with Range support so that seeking works)
//   podiverse-art://    serves resized, cached cover images
// bypassCSP: the UI's Content-Security-Policy must not block these schemes
protocol.registerSchemesAsPrivileged([
  { scheme: 'podiverse-media', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: true } },
  { scheme: 'podiverse-art', privileges: { standard: true, secure: true, supportFetchAPI: true, bypassCSP: true } },
]);

// Data folder override for development/testing: PODIVERSE_DATA=<folder> keeps the database, settings, downloads and cache
// out of the real user profile. Must happen before requestSingleInstanceLock and before the 'ready' event.
if (process.env.PODIVERSE_DATA) app.setPath('userData', process.env.PODIVERSE_DATA);
// Allow only one program instance; a second instance quits and brings the first one to the front (see 'second-instance' below)
// Windows: the app id groups the taskbar buttons and links shortcuts, notifications and the media overlay to Podiverse
// (the same id as build.appId in package.json, which the installer gives to its shortcuts)
if (process.platform === 'win32') app.setAppUserModelId('app.podiverse.desktop');
// Start-up times (ms since the main process began): written to startup-times.json in the data folder after the start, so that a slow
// start can be analysed (also the marks of the UI, see 'app:startup' in app.js)
const T0 = Date.now(), startMarks = [];
const mark = (name) => { startMarks.push([name, Date.now() - T0]); lastAct = name; };
// Performance log (perf-log.json in the data folder, the last 150 entries): IPC requests that took longer than 150 ms ('ipc'), times
// the main process was blocked for more than 250 ms ('main'), long tasks of the UI over 200 ms ('ui', reported by app.js with the view)
// - to find out what makes the program stutter on a given computer
const perfEntries = [];
let perfTimer = null;
function perfLog(kind, what, ms) {
  perfEntries.push({ at: new Date().toISOString(), kind, what: String(what).slice(0, 80), ms: Math.round(ms), since: Date.now() - T0 });
  if (perfEntries.length > 150) perfEntries.shift();
  clearTimeout(perfTimer);
  perfTimer = setTimeout(() => { try { fs.writeFileSync(path.join(app.getPath('userData'), 'perf-log.json'), JSON.stringify({ version: app.getVersion(), platform: process.platform + ' ' + os.release(), entries: perfEntries }, null, 1)); } catch { /* not writable */ } }, 2000);
}
// (lastAct = the last thing the main process started - IPC request, start step, protocol request -, named with a block)
let lagLast = performance.now(), lastAct = 'start';
{ const h0 = ipcMain.handle.bind(ipcMain); ipcMain.handle = (ch, fn) => h0(ch, (e, ...a) => { lastAct = ch; return fn(e, ...a); }); }
setInterval(() => { const now = performance.now(), lag = now - lagLast - 100; lagLast = now; if (lag > 250) perfLog('main', 'blocked after ' + lastAct, lag); }, 100).unref();
let startUi = null; // marks of the UI
// Runs fn once the UI has shown its first view (or after 15 seconds)
const uiReady = [];
function afterUi(fn) { if (startUi) fn(); else uiReady.push(fn); }
function uiIsReady() { while (uiReady.length) { try { uiReady.shift()(); } catch (e) { console.warn(e); } } }
setTimeout(() => { if (!startUi) { startUi = startUi || {}; uiIsReady(); } }, 15000);
function writeStartupTimes() {
  // (rosetta: the Intel version runs on a Mac with Apple silicon - translated, which makes every start and everything else much slower)
  const out = { version: app.getVersion(), platform: process.platform + ' ' + os.release(), arch: process.arch, rosetta: !!app.runningUnderARM64Translation, at: new Date(T0).toISOString(), main: Object.fromEntries(startMarks), ui: startUi || {} };
  try { fs.writeFileSync(path.join(app.getPath('userData'), 'startup-times.json'), JSON.stringify(out, null, 2)); } catch { /* not writable */ }
}
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();

// Main window (null while none exists)
let win = null;
// Database connection; set to null on quit so that late requests are answered with nothing instead of crashing
let db = null;
// Default folders inside the data folder: { downloads, art } - set at startup
let dirs = {};
// Identification used towards feed and media servers
const UA = `Podiverse/${app.getVersion()} (+podcast client)`;

/* ---------- Settings ---------- */
// Supported UI languages (codes as in renderer/i18n-*.js)
const LANGS = ['de', 'en', 'da', 'fr', 'ga', 'it', 'nl', 'no', 'pt', 'sv', 'es'];
// Selectable button colors (the actual color values are in renderer/styles.css)
const ACCENTS = ['purple', 'blue', 'teal', 'green', 'orange', 'red', 'pink'];
// Update intervals in milliseconds ('never' = 0 = no automatic update)
const INTERVALS = { never: 0, '1h': 3600e3, '6h': 6 * 3600e3, '12h': 12 * 3600e3, '1d': 864e5, '1w': 7 * 864e5 };
// Periods of the 'Latest episodes' view: only episodes published within this period are shown. 'refresh' = published since the update
// before the last full update (i.e. the episodes the last update brought), 'all' = no time limit. The value is the length in ms.
const LATEST_RANGES = { refresh: -1, '24h': 864e5, '48h': 2 * 864e5, '7d': 7 * 864e5, '14d': 14 * 864e5, '1m': 30 * 864e5, all: 0 };
// Allowed skip distances (seconds) of the forward/back buttons
const SKIPS = [5, 10, 15, 30, 45, 60, 90, 120];
// Default values of all settings. accent = button color: until the user picks a color (accentChosen) the default 'teal' applies.
// autoDeleteDl = delete a downloaded episode after it has been played to the end, discoverOn = the 'Discover' view (search in the Apple directory and charts) is available.
// notifyNew / notifyDl / notifyNext = notifications of new episodes, finished downloads and the next episode of the queue,
// confirmUnsub = ask before unsubscribing from a podcast, latestRange = period of the 'Latest episodes' view (see LATEST_RANGES), lastRefresh = time of the last full update (used for the interval),
// prevRefresh = time of the full update before it (start of the period 'since the last update'),
// syncDir = folder of the synchronisation across devices ('' = off, see sync.js), deviceId = random id of this device for the synchronisation,
// syncSettings = also synchronise the settings of SYNCED_SETTINGS, setTs = time stamps of their last change { key: ms },
// updateCheck = look for a new version of Podiverse (see the section 'Update notice'), updateLast = time of the last automatic check,
// homeOn = the view 'Recommendations' is available, recExternal = it also recommends podcasts that are not subscribed (podcast directories),
// dirSource = podcast directories of 'Discover' and the recommendations: 'both', 'apple' or 'pi' (Podcast Index),
// wpUrl / wpUser / wpSecret = synchronisation through WordPress (see wpsync.js; '' = off): address of the plugin's interface, user name,
// keys of this device (JSON { priv, pub, enc }, encrypted like gpPass - the password itself is not stored)
// gpService / gpServer / gpUser / gpPass = gpodder synchronisation ('' = off, 'nextcloud' or 'gpodder'; see gpodder.js) - the password is stored
// encrypted with the key store of the system (safeStorage), see gpPassword
// startView = view shown at program start (see START_VIEWS), bundleIcon = color of the custom icon set on the macOS app (see setAppIcon)
// Download rules (see the section 'Download rules'): autoDeleteDays = played downloads are deleted this many days after playing (0 = at
// once; only with autoDeleteDl), dlKeepN = per podcast only the newest N downloads are kept (0 = all; a podcast can have its own number),
// dlMaxGB = storage limit of the downloads in GB (0 = none), dlNoMetered = automatic downloads not over mobile/tethering/metered
// connections, dlTimeOn / dlFrom / dlTo = automatic downloads only between these times ('HH:MM'; may span midnight)
const START_VIEWS = ['nowplaying', 'home', 'discover', 'shows', 'latest', 'playlists', 'saved', 'downloads', 'history'];
// Allowed values of the download rules (days after playing, downloads per podcast, storage limit in GB)
const DL_DAYS = [0, 1, 3, 7, 14, 30], DL_KEEP = [0, 1, 2, 3, 5, 10, 20], DL_GB = [0, 1, 2, 5, 10, 20, 50, 100];
const DEFAULTS = { autoDeleteDays: 0, dlKeepN: 0, dlMaxGB: 0, dlNoMetered: false, dlTimeOn: false, dlFrom: '22:00', dlTo: '06:00', startView: 'shows', bundleIcon: '', gpService: '', gpServer: '', gpUser: '', gpPass: '', wpUrl: '', wpUser: '', wpSecret: '', syncDir: '', deviceId: '', syncSettings: false, setTs: {}, updateCheck: true, updateLast: 0, homeOn: true, recExternal: true, dirSource: 'both', notifyNew: true, notifyDl: true, notifyNext: true, dlParallel: 1, downloadDir: '', stats: true, skipBack: 15, skipFwd: 30, lang: 'auto', theme: 'auto', accent: 'teal', accentChosen: false, interval: '1d', onStart: true, autoDeleteDl: false, discoverOn: true, latestRange: '7d', confirmUnsub: true, lastRefresh: 0, prevRefresh: 0, historyOn: true, histClear: 0, reviewHide: 0, snipV: 0 };
// Settings that are synchronised across devices if syncSettings is on. Not synchronised are the ones that belong to a device: folders
// (downloads, synchronisation), parallel downloads (depends on the connection), the device id and the times of the last updates.
const SYNCED_SETTINGS = ['lang', 'theme', 'accent', 'accentChosen', 'skipBack', 'skipFwd', 'interval', 'onStart', 'autoDeleteDl', 'discoverOn',
  'latestRange', 'confirmUnsub', 'notifyNew', 'notifyDl', 'notifyNext', 'stats', 'updateCheck', 'homeOn', 'recExternal', 'dirSource', 'startView', 'autoDeleteDays',
  'historyOn', 'histClear', 'reviewHide'];
// Current settings in memory (saved to settings.json on every change)
let settings = { ...DEFAULTS, setTs: {} };
// Path of the settings file inside the data folder
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
// Reads settings.json (if present). If the file is missing or broken, the defaults apply.
function loadSettings() {
  let j;
  try { j = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { return; /* no or broken file: the defaults apply */ }
  setSettings(j, false, { ts: {} });
  settings.setTs = {};
  if (j.setTs && typeof j.setTs === 'object') { for (const k of SYNCED_SETTINGS) if (Number.isFinite(j.setTs[k])) settings.setTs[k] = j.setTs[k]; }
  // Settings of a version without time stamps: values that differ from the default count as changed now, so that a device with the
  // synchronisation of settings on passes them on to the others
  else { const now = Date.now(); for (const k of SYNCED_SETTINGS) if (settings[k] !== DEFAULTS[k]) settings.setTs[k] = now; setSettings({}, true, { ts: {} }); }
}
// Applies settings from 'p' - every value is validated individually (type/range), invalid values are ignored.
// save=false: change in memory only (used when loading the file). The time of the change is noted for the synchronised settings that
// changed (opts.ts = { key: ms } gives the times instead - values taken over from another device keep that device's time); then the
// update process gets the new values for the synchronisation of settings.
function setSettings(p, save = true, opts = {}) {
  const before = Object.fromEntries(SYNCED_SETTINGS.map((k) => [k, settings[k]]));
  const syncWas = settings.syncSettings;
  if (p.lang === 'auto' || LANGS.includes(p.lang)) settings.lang = p.lang;
  if (['auto', 'light', 'dark'].includes(p.theme)) settings.theme = p.theme;
  if (Number.isInteger(p.dlParallel) && p.dlParallel >= 1 && p.dlParallel <= 5) settings.dlParallel = p.dlParallel;
  if (typeof p.downloadDir === 'string' && p.downloadDir.length < 1000 && (p.downloadDir === '' || path.isAbsolute(p.downloadDir))) settings.downloadDir = p.downloadDir;
  if (typeof p.stats === 'boolean') settings.stats = p.stats;
  if (SKIPS.includes(p.skipBack)) settings.skipBack = p.skipBack;
  if (SKIPS.includes(p.skipFwd)) settings.skipFwd = p.skipFwd;
  if (ACCENTS.includes(p.accent)) settings.accent = p.accent;
  if (typeof p.accentChosen === 'boolean') settings.accentChosen = p.accentChosen;
  if (p.interval in INTERVALS) settings.interval = p.interval;
  if (typeof p.onStart === 'boolean') settings.onStart = p.onStart;
  if (typeof p.autoDeleteDl === 'boolean') settings.autoDeleteDl = p.autoDeleteDl;
  if (typeof p.discoverOn === 'boolean') settings.discoverOn = p.discoverOn;
  if (p.latestRange in LATEST_RANGES) settings.latestRange = p.latestRange;
  if (typeof p.confirmUnsub === 'boolean') settings.confirmUnsub = p.confirmUnsub;
  for (const k of ['notifyNew', 'notifyDl', 'notifyNext']) if (typeof p[k] === 'boolean') settings[k] = p[k];
  if (Number.isFinite(p.lastRefresh)) settings.lastRefresh = p.lastRefresh;
  if (Number.isFinite(p.prevRefresh)) settings.prevRefresh = p.prevRefresh;
  if (typeof p.syncDir === 'string' && p.syncDir.length < 1000 && (p.syncDir === '' || path.isAbsolute(p.syncDir))) settings.syncDir = p.syncDir;
  if (typeof p.deviceId === 'string' && /^[0-9a-f]{32}$/.test(p.deviceId)) settings.deviceId = p.deviceId;
  if (typeof p.syncSettings === 'boolean') settings.syncSettings = p.syncSettings;
  if (typeof p.updateCheck === 'boolean') settings.updateCheck = p.updateCheck;
  if (typeof p.homeOn === 'boolean') settings.homeOn = p.homeOn;
  // 'History' view on/off, the time the history was cleared (episodes heard before are not listed), the year whose review was hidden
  if (typeof p.historyOn === 'boolean') settings.historyOn = p.historyOn;
  if (Number.isFinite(p.histClear) && p.histClear >= 0) settings.histClear = p.histClear;
  if (Number.isInteger(p.reviewHide) && p.reviewHide >= 0 && p.reviewHide < 10000) settings.reviewHide = p.reviewHide;
  if (typeof p.bundleIcon === 'string' && /^[a-z]{0,10}$/.test(p.bundleIcon)) settings.bundleIcon = p.bundleIcon;
  if (START_VIEWS.includes(p.startView)) settings.startView = p.startView;
  if (DL_DAYS.includes(p.autoDeleteDays)) settings.autoDeleteDays = p.autoDeleteDays;
  if (DL_KEEP.includes(p.dlKeepN)) settings.dlKeepN = p.dlKeepN;
  if (DL_GB.includes(p.dlMaxGB)) settings.dlMaxGB = p.dlMaxGB;
  for (const k of ['dlNoMetered', 'dlTimeOn']) if (typeof p[k] === 'boolean') settings[k] = p[k];
  for (const k of ['dlFrom', 'dlTo']) if (typeof p[k] === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(p[k])) settings[k] = p[k];
  if (typeof p.recExternal === 'boolean') settings.recExternal = p.recExternal;
  if (['both', 'apple', 'pi'].includes(p.dirSource)) settings.dirSource = p.dirSource;
  if (['', 'nextcloud', 'gpodder'].includes(p.gpService)) settings.gpService = p.gpService;
  if (typeof p.gpServer === 'string' && p.gpServer.length < 500 && (p.gpServer === '' || /^https?:\/\//i.test(p.gpServer))) settings.gpServer = p.gpServer.trim();
  if (typeof p.gpUser === 'string' && p.gpUser.length < 200) settings.gpUser = p.gpUser.trim();
  if (typeof p.gpPass === 'string' && p.gpPass.length < 4000) settings.gpPass = p.gpPass;
  if (typeof p.wpUrl === 'string' && p.wpUrl.length < 1000 && (p.wpUrl === '' || /^https?:\/\//i.test(p.wpUrl))) settings.wpUrl = p.wpUrl;
  if (typeof p.wpUser === 'string' && p.wpUser.length < 200) settings.wpUser = p.wpUser;
  if (typeof p.wpSecret === 'string' && p.wpSecret.length < 8000) settings.wpSecret = p.wpSecret;
  if (Number.isFinite(p.updateLast)) settings.updateLast = p.updateLast;
  // (2 = the snippets were made longer once, see resnipAll in cleaner.js)
  if (Number.isInteger(p.snipV)) settings.snipV = p.snipV;
  const changed = SYNCED_SETTINGS.filter((k) => settings[k] !== before[k]);
  for (const k of changed) settings.setTs[k] = opts.ts && Number.isFinite(opts.ts[k]) ? opts.ts[k] : Date.now();
  if (save && (changed.length || settings.syncSettings !== syncWas)) syncPushSettings();
  if (save) { try { fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2)); } catch { /* the settings cannot be saved (e.g. read-only folder): keep working with the values in memory */ } }
}
// The target folder is determined anew for every download so that a change takes effect immediately.
function dlDir() {
  const d = settings.downloadDir;
  if (d) { try { fs.mkdirSync(d, { recursive: true }); fs.accessSync(d, fs.constants.W_OK); return d; } catch { /* the chosen folder is unusable: fall back to the default folder */ } }
  return dirs.downloads;
}
// Sets the color scheme of the program. With nativeTheme.themeSource the UI (CSS 'prefers-color-scheme') either follows the
// operating system ('system') or stays fixed light/dark. Also adjusts the window background color (no flashing).
function applyTheme() {
  nativeTheme.themeSource = settings.theme === 'auto' ? 'system' : settings.theme;
  if (win && !win.isDestroyed()) win.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#ffffff');
}
// Settings that are passed on to the UI (including the system languages for automatic language detection, and the program version)
const publicSettings = () => ({ lang: settings.lang, theme: settings.theme, accent: settings.accentChosen ? settings.accent : 'teal', country: country(), dlParallel: settings.dlParallel, downloadDir: settings.downloadDir, dlDirNow: settings.downloadDir || (dirs.downloads || ''), stats: settings.stats, skipBack: settings.skipBack, skipFwd: settings.skipFwd, interval: settings.interval, onStart: settings.onStart, autoDeleteDl: settings.autoDeleteDl, discoverOn: settings.discoverOn, latestRange: settings.latestRange, confirmUnsub: settings.confirmUnsub,
  notifyNew: settings.notifyNew, notifyDl: settings.notifyDl, notifyNext: settings.notifyNext, syncDir: settings.syncDir, syncSettings: settings.syncSettings, updateCheck: settings.updateCheck, homeOn: settings.homeOn, recExternal: settings.recExternal, startView: settings.startView, autoDeleteDays: settings.autoDeleteDays, dlKeepN: settings.dlKeepN, dlMaxGB: settings.dlMaxGB,
  dlNoMetered: settings.dlNoMetered, dlTimeOn: settings.dlTimeOn, dlFrom: settings.dlFrom, dlTo: settings.dlTo, dirSource: settings.dirSource, piAvailable: PI.available(),
  historyOn: settings.historyOn, reviewHide: settings.reviewHide, rosetta: !!app.runningUnderARM64Translation,
  gpService: settings.gpService, gpServer: settings.gpServer, gpUser: settings.gpUser, gpHasPass: !!settings.gpPass,
  wpUrl: settings.wpUrl, wpUser: settings.wpUser, wpOn: !!wpCfg(),
  systemLangs: [...app.getPreferredSystemLanguages(), app.getLocale()], version: app.getVersion() });
// Start time of the program (for the delayed catch-up update)
const STARTED = Date.now();
const CATCHUP_DELAY = 15 * 60e3; // an overdue update (with update-at-startup disabled) is made up for only 15 minutes after the start
// Called every minute: updates all podcasts when the configured interval has elapsed.
// If the update at startup is disabled, an overdue update is made up for at the earliest CATCHUP_DELAY after program start.
function autoRefreshTick() {
  const ms = INTERVALS[settings.interval];
  if (!settings.onStart && Date.now() - STARTED < CATCHUP_DELAY) return;
  if (ms && Date.now() - settings.lastRefresh >= ms) refreshAll(false);
}

// General helper functions
/* ---------- Helper functions ---------- */
// Limits the number of concurrently running asynchronous tasks (e.g. downloads, feed requests).
// max may be a number or a function (the limit is then re-read on every decision, so a changed setting takes effect immediately).
// Returns a function to which a task (async function) is passed; it yields a promise with the task's result.
// .pump() starts waiting tasks in case the limit was raised.
function limiter(max) {
  let active = 0; const q = [];
  const cap = () => (typeof max === 'function' ? max() : max);
  const next = () => {
    while (active < cap() && q.length) {
      active++;
      const { fn, res, rej } = q.shift();
      fn().then(res, rej).finally(() => { active--; next(); });
    }
  };
  const run = (fn) => new Promise((res, rej) => { q.push({ fn, res, rej }); next(); });
  run.pump = next;
  return run;
}
// Sends an event to the UI (if the window still exists)
const send = (ch, data) => { if (win && !win.isDestroyed()) win.webContents.send(ch, data); };
let changedTimer = null, changedKinds = new Set();
// Tells the UI that data has changed. Several notifications within 250 ms are merged into one so that mass changes (feed update, OPML
// import) do not make the UI rebuild constantly. kind = what changed, so that the UI updates only what is affected: 'queue' (Up next),
// 'playlists', 'eps' (played/saved/kept), 'dl' (downloads), 'shows' (subscriptions, podcast information), 'feeds' (updates, import),
// 'sync' (values of other devices), 'all'
function dataChanged(kind = 'all') {
  changedKinds.add(kind);
  clearTimeout(changedTimer);
  changedTimer = setTimeout(() => { const k = [...changedKinds]; changedKinds = new Set(); send('data:changed', k); }, 250);
}
// SHA-1 hash as hex text (only used to build unique file names in the cover cache, not for security)
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');
// Mapping file extension -> MIME type for served media files
const MIME = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav',
  '.flac': 'audio/flac', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.jpg': 'image/jpeg' };

// Serves a local file as an HTTP response (for podiverse-media:// and podiverse-art://).
// Supports 'Range' requests (partial content) that the media player needs for seeking and preloading:
//   206 + Content-Range for a valid range, 416 for an invalid one, otherwise 200 with the whole file.
// cache: optional Cache-Control header (covers never change).
async function serveFile(file, req, type, cache) {
  const st = await fs.promises.stat(file);
  const size = st.size;
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes' };
  if (cache) headers['Cache-Control'] = cache;
  const range = req.headers.get('range');
  const m = range && /bytes=(\d*)-(\d*)/.exec(range);
  if (m) {
    let start = m[1] ? +m[1] : 0, end = m[2] ? +m[2] : size - 1;
    if (!m[1] && m[2]) { start = Math.max(0, size - +m[2]); end = size - 1; }
    end = Math.min(end, size - 1);
    if (start >= size || end < start) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    headers['Content-Length'] = String(end - start + 1);
    return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })), { status: 206, headers });
  }
  headers['Content-Length'] = String(size);
  return new Response(Readable.toWeb(fs.createReadStream(file)), { status: 200, headers });
}

// Network request with a time limit (default 30 s); aborts via AbortController if the server does not answer. Follows redirects.
async function fetchWithTimeout(url, opts = {}, ms = 30000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try { return await net.fetch(url, { ...opts, signal: ac.signal, redirect: 'follow' }); }
  finally { clearTimeout(t); }
}

// Parsing large XML feeds happens in worker threads (feedworker.js) so that the window and playback never stutter.
// There are at most two workers; jobs are distributed round-robin.
/* ---------- Worker pool for parsing ---------- */
// workers = started workers; wi = next worker (round robin); wid = running job id; wpending = open jobs (id -> promise functions)
const workers = [];
let wi = 0, wid = 0;
const wpending = new Map();
// Returns the next worker; starts a new one if needed (max. 2) and wires its replies to the waiting promises.
function getWorker() {
  if (workers.length < 2) {
    const w = new Worker(path.join(__dirname, 'feedworker.js'));
    w.on('message', ({ id, result, error }) => {
      const p = wpending.get(id); if (!p) return; wpending.delete(id);
      error ? p.rej(new Error(error)) : p.res(result);
    });
    w.on('error', (e) => { for (const p of wpending.values()) p.rej(e); wpending.clear(); });
    workers.push(w);
  }
  return workers[wi++ % workers.length];
}
// Sends XML to a worker for parsing. outlines=true: the text is an OPML file (list of feed URLs), otherwise a podcast feed.
// Returns a promise with the result or an error.
// prevHash: fingerprint of the feed at its last update; if the text still has it, the worker answers just { unchanged: true, hash }
function parseInWorker(xml, outlines = false, prevHash = null) {
  return new Promise((res, rej) => {
    const id = ++wid; wpending.set(id, { res, rej });
    getWorker().postMessage({ id, xml, outlines, prevHash });
  });
}

// Loading feeds and writing them to the database
/* ---------- Feeds ---------- */
// Loading and storing of feeds is in feeds.js (shared with the update process). In the main process it is used for reading only -
// checks for duplicates, the analysis of an OPML file, information of shows; everything that writes feeds into the library
// (updating, subscribing, resetting information) runs in the update process (see the section 'Update process' below).
const F = Feeds.create({ db: () => db, userAgent: UA, readFeed: (text, prev) => parseInWorker(text, false, prev) });
const { fetchFeed, parseEdits, catsOf, normUrl, findSubscribedByUrl, findSubscribedByName, dupResult, isDead } = F;
// Chapters and transcripts (see extras.js)
const X = Extras.create({ db: () => db, fetch: (url, opts) => fetchWithTimeout(url, opts), userAgent: UA });

// Feeds that were downloaded but could not be read (the last 5, address -> text exactly as received). The 'Add feed' window offers to
// save such a feed to a file (feed:saveDebug) so that the defect can be analysed. The update process reports them ('unreadable').
const unreadable = new Map();
function rememberUnreadable(url, text) {
  unreadable.delete(url); unreadable.set(url, text);
  while (unreadable.size > 5) unreadable.delete(unreadable.keys().next().value);
}

/* ---------- Update process ---------- */
// The update process (updater.js, an Electron utility process next to the main process) downloads feeds, reads them and writes them into
// the database with its own connection - so the program never stutters while podcasts are updated or subscribed. It is started on first
// use and again after it stopped; jobs are matched by id. Events: progress of a full update (passed on to the UI), new episodes of shows
// with automatic downloads (the downloads run in the main process), feeds that could not be read.
let updater = null, upJob = 0;
const upJobs = new Map();
function startUpdater() {
  updater = utilityProcess.fork(path.join(__dirname, 'updater.js'), [], { serviceName: 'Podiverse Updater' });
  updater.on('message', (m) => {
    if (m.id) { const j = upJobs.get(m.id); upJobs.delete(m.id); if (j) { if (m.error !== undefined) j.reject(new Error(m.error)); else j.resolve(m.result); } return; }
    if (m.event === 'progress' && upProgress) upProgress(m);
    else if (m.event === 'autoDownload') autoDownload(m.ids);
    else if (m.event === 'newEpisodes') queueNewEpisodes(m);
    else if (m.event === 'unreadable') rememberUnreadable(m.url, m.text);
    else if (m.event === 'syncStatus') { syncStatus = m.status; send('sync:status', syncStatus); }
    else if (m.event === 'syncApplied') syncApplied(m);
    else if (m.event === 'syncSettings') syncTakeSettings(m);
    else if (m.event === 'gpStatus') { gpStatus = m.status; send('gp:status', gpStatus); }
    else if (m.event === 'wpStatus') { wpStatus = m.status; if (wpStatus.state && wpStatus.state !== 'pending') wpCode = null; send('wp:status', wpPublic()); }
  });
  updater.on('exit', () => {
    for (const j of upJobs.values()) j.reject(new Error('The update process stopped'));
    upJobs.clear(); updater = null;
    // the synchronisation runs in the update process: start it again if it stopped unexpectedly
    if ((settings.syncDir || gpCfg() || wpCfg()) && !quitting) setTimeout(() => { if (!updater && !quitting) startUpdater(); }, 5000);
  });
  updater.postMessage({ type: 'init', db: path.join(app.getPath('userData'), 'podiverse.db'), userAgent: UA });
  if (settings.syncDir) updater.postMessage({ type: 'syncConfig', ...syncCfg() });
  if (gpCfg()) updater.postMessage({ type: 'gpConfig', cfg: gpCfg() });
  if (wpCfg()) updater.postMessage({ type: 'wpConfig', cfg: wpCfg() });
}
// Sends a job to the update process and resolves with its result (rejects with its error)
function updaterCall(type, args) {
  return new Promise((resolve, reject) => {
    if (!updater) startUpdater();
    const id = ++upJob;
    upJobs.set(id, { resolve, reject });
    updater.postMessage({ type, id, ...args });
  });
}
let upProgress = null; // receives the progress messages of the running full update
// New episodes for the notification (event 'newEpisodes' of the update process): collected and passed on to the UI as one message
// ('notify:new' - the UI shows the notification in its language) at the end of a full update, or 3 seconds after the last one otherwise
let newEps = [], newEpsTimer = null;
function queueNewEpisodes(m) {
  newEps.push({ show: m.show, eps: m.eps });
  clearTimeout(newEpsTimer);
  newEpsTimer = setTimeout(flushNewEpisodes, refreshing ? 600e3 : 3000);
}
function flushNewEpisodes() {
  clearTimeout(newEpsTimer);
  if (newEps.length && settings.notifyNew) send('notify:new', newEps);
  newEps = [];
}
/* ---------- Update notice ---------- */
// Looks for a newer version among the releases of the GitHub repository UPDATE_REPO (the build publishes every version there, see
// .github/workflows/build.yml): automatically 15 seconds after the start and then once a day (setting updateCheck), and on request
// ('Check now' in the settings). Only the public release information is requested - nothing about the user is sent. A newer version is
// passed to the UI ('update:state'), which shows a notice with a link to the release page; nothing is downloaded or installed.
// Result: { state: 'new' | 'current' | 'error', version, url, error }.
const UPDATE_REPO = 'Chrisski333/Podiverse';
let updateInfo = null;
// Compares versions 'x.y.z' (a 'v' in front is ignored): > 0 if a is newer
const cmpVersion = (a, b) => { const p = (v) => String(v).replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0); const x = p(a), y = p(b); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };
async function checkUpdate() {
  try {
    const res = await fetchWithTimeout(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, { headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' } }, 15000);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    const version = String(j.tag_name || '').replace(/^v/i, '');
    const url = /^https:\/\/github\.com\//.test(j.html_url || '') ? j.html_url : `https://github.com/${UPDATE_REPO}/releases/latest`;
    updateInfo = { state: cmpVersion(version, app.getVersion()) > 0 ? 'new' : 'current', version, url };
  } catch (e) {
    updateInfo = { state: 'error', error: String((e && e.message) || e) };
  }
  if (updateInfo.state === 'new') send('update:state', updateInfo);
  return updateInfo;
}
// Automatic check: once after the start, then once a day
function updateTick() {
  if (!settings.updateCheck) return;
  if (updateInfo && Date.now() - settings.updateLast < 864e5 - 60e3) return;
  setSettings({ updateLast: Date.now() });
  checkUpdate();
}

/* ---------- App icon in the button color ---------- */
// The UI draws the icon (PNG, 512 px; on macOS 1024 px in the shape of macOS icons, with margin and shadow) and passes it here:
//   macOS    Dock icon of the running program (app.dock.setIcon), and as the custom icon of the app itself (as with 'Get Info' in the
//            Finder: NSWorkspace setIcon via osascript), so that the Dock at the start, the Finder and Launchpad show it too
//   Windows  window icon, and the icon of the program's shortcuts (start menu, desktop, pinned to the taskbar): Windows shows the icon of
//            the start menu shortcut in the taskbar, because Podiverse uses its own app id (setAppUserModelId). The icon is stored as an .ico
//            file with a name per color (a new name, so that the icon cache of Windows does not keep the old picture).
//   Linux    window icon
// Teal (accent 'teal') is the original icon: the custom icon of the app is removed again and the shortcuts get the icon of the program file.
const ICON_DIR = () => path.join(app.getPath('userData'), 'Icons');
// .ico file with PNG images of several sizes (Windows Vista and later read PNG inside .ico)
function icoFrom(img) {
  const pngs = [256, 64, 48, 32, 24, 16].map((n) => ({ n, data: img.resize({ width: n, height: n, quality: 'best' }).toPNG() }));
  const head = Buffer.alloc(6 + 16 * pngs.length);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(pngs.length, 4);
  let off = head.length;
  pngs.forEach(({ n, data }, i) => {
    const o = 6 + 16 * i;
    head.writeUInt8(n >= 256 ? 0 : n, o); head.writeUInt8(n >= 256 ? 0 : n, o + 1); head.writeUInt8(0, o + 2); head.writeUInt8(0, o + 3);
    head.writeUInt16LE(1, o + 4); head.writeUInt16LE(32, o + 6); head.writeUInt32LE(data.length, o + 8); head.writeUInt32LE(off, o + 12);
    off += data.length;
  });
  return Buffer.concat([head, ...pngs.map((p) => p.data)]);
}
// Shortcuts of Podiverse whose icon follows the color (only shortcuts that start this program)
function winShortcuts() {
  const ad = app.getPath('appData');
  return [path.join(ad, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Podiverse.lnk'), path.join(app.getPath('desktop'), 'Podiverse.lnk'),
    path.join(ad, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar', 'Podiverse.lnk')]
    .filter((p) => { try { return fs.existsSync(p) && path.resolve(shell.readShortcutLink(p).target).toLowerCase() === process.execPath.toLowerCase(); } catch { return false; } });
}
function setAppIcon(dataUrl, accent) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,') || dataUrl.length > 8e6) return;
  const img = nativeImage.createFromDataURL(dataUrl);
  if (img.isEmpty()) return;
  const k = /^[a-z]{3,10}$/.test(accent || '') ? accent : 'teal', original = k === 'teal';
  try { fs.mkdirSync(ICON_DIR(), { recursive: true }); } catch { /* the folder exists */ }
  if (process.platform === 'darwin') {
    if (app.dock) app.dock.setIcon(img);
    // the app bundle (…/Podiverse.app) - only in the installed program, not when running from the source folder
    const bundle = path.resolve(process.execPath, '..', '..', '..');
    if (!app.isPackaged || !bundle.endsWith('.app')) return;
    // (only when the color changed since the last time - the custom icon stays on the app; setting it again at every start would
    // cost time and make the Dock and the Finder redraw it)
    if (settings.bundleIcon === k) return;
    const png = path.join(ICON_DIR(), `podiverse-${k}-mac.png`);
    try { if (!original) fs.writeFileSync(png, img.toPNG()); } catch { return; }
    const script = "function run(a) { ObjC.import('AppKit'); var img = a[0] ? $.NSImage.alloc.initWithContentsOfFile(a[0]) : null; " +
      'return $.NSWorkspace.sharedWorkspace.setIconForFileOptions(img, a[1], 0); }';
    execFile('osascript', ['-l', 'JavaScript', '-e', script, original ? '' : png, bundle], (err) => { if (err) console.warn('app icon:', err.message); else setSettings({ bundleIcon: k }); });
  } else if (process.platform === 'win32') {
    if (win && !win.isDestroyed()) win.setIcon(img);
    let ico = process.execPath;
    if (!original) {
      ico = path.join(ICON_DIR(), `podiverse-${k}.ico`);
      try { if (!fs.existsSync(ico)) fs.writeFileSync(ico, icoFrom(img)); } catch { return; }
    }
    for (const lnk of winShortcuts()) { try { shell.writeShortcutLink(lnk, 'update', { icon: ico, iconIndex: 0 }); } catch { /* no rights */ } }
  } else if (win && !win.isDestroyed()) win.setIcon(img);
}

/* ---------- gpodder synchronisation (podcast apps on other devices, e.g. AntennaPod) ---------- */
// Runs in the update process (see gpodder.js); here: the account (password encrypted with safeStorage - prefix 'enc:'; where the system
// offers no key store, e.g. Linux without a keyring, it is only base64 encoded - prefix 'b64:'), the configuration and its state.
let gpStatus = { on: false };
// (decrypted once and kept in memory: on macOS every access to the key store can take a while and may even ask the user)
let gpPassCache = null;
const gpPassword = () => {
  const v = settings.gpPass || '';
  if (gpPassCache && gpPassCache.v === v) return gpPassCache.p;
  const p = gpDecrypt(v); gpPassCache = { v, p }; return p;
};
const gpDecrypt = (v) => {
  try {
    if (v.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(v.slice(4), 'base64'));
    if (v.startsWith('b64:')) return Buffer.from(v.slice(4), 'base64').toString('utf8');
  } catch { /* key store not available any more */ }
  return '';
};
const gpSeal = (pass) => (safeStorage.isEncryptionAvailable() ? 'enc:' + safeStorage.encryptString(pass).toString('base64') : 'b64:' + Buffer.from(pass, 'utf8').toString('base64'));
// Configuration for the update process (null = off). The device id identifies Podiverse on the server (gpodder.net lists it as a device).
function gpCfg() {
  if (!settings.gpService || !settings.gpUser || !settings.gpPass) return null;
  if (settings.gpService === 'nextcloud' && !settings.gpServer) return null;
  return { service: settings.gpService, server: settings.gpServer, user: settings.gpUser, pass: gpPassword(), deviceId: 'podiverse-' + settings.deviceId.slice(0, 8),
    deviceName: 'Podiverse (' + os.hostname().replace(/\.local$/i, '') + ')' };
}
// New account data from the settings (p = { service, server, user, pass }; pass undefined = keep the stored password). Another server or
// user starts the synchronisation anew (first synchronisation: the lists are joined). Returns the state after a first round.
async function gpSet(p) {
  const before = [settings.gpService, settings.gpServer, settings.gpUser].join('|');
  const patch = { gpService: p.service || '', gpServer: String(p.server || '').trim().replace(/\/+$/, ''), gpUser: String(p.user || '') };
  if (typeof p.pass === 'string' && p.pass) patch.gpPass = gpSeal(p.pass);
  if (!patch.gpService) Object.assign(patch, { gpPass: '' });
  setSettings(patch);
  const reset = before !== [settings.gpService, settings.gpServer, settings.gpUser].join('|') || (typeof p.pass === 'string' && !!p.pass);
  const cfg = gpCfg();
  try {
    await updaterCall('gpConfig', { cfg, reset });
    return cfg ? await updaterCall('gpNow', {}) : { on: false };
  } catch (e) { return { on: !!cfg, error: String(e.message || e) }; }
}

/* ---------- Synchronisation across devices ---------- */
// Runs in the update process (see sync.js); the main process chooses the folder, passes the configuration on and reacts to changes.
// The files go into the sub folder SYNC_SUB of the chosen folder (unless the chosen folder is that sub folder already).
const SYNC_SUB = 'Podiverse Sync';
let syncStatus = { on: false };
// Synchronised settings with their time stamps for the update process (null = the settings are not synchronised)
const syncSettingsData = () => (settings.syncSettings ? { values: Object.fromEntries(SYNCED_SETTINGS.map((k) => [k, settings[k]])), ts: { ...settings.setTs } } : null);
const syncCfg = () => ({ dir: settings.syncDir, deviceId: settings.deviceId, deviceName: os.hostname().replace(/\.local$/i, ''), version: app.getVersion(), settings: syncSettingsData() });
// Passes changed settings (or that their synchronisation was switched on/off) to the update process
// (both ways of the synchronisation - folder and WordPress - get them)
function syncPushSettings() { if ((settings.syncDir || settings.wpSecret) && updater) updaterCall('syncSettings', { data: syncSettingsData() }).catch(() => {}); }
// Settings of another device that are newer than the ones here (event 'syncSettings' of the update process): take them over with their
// time stamps and pass them on to the UI ('settings:changed')
function syncTakeSettings(m) {
  if (!settings.syncSettings || !m.values) return;
  setSettings(m.values, true, { ts: m.ts || {} });
  applyTheme(); dl.limit.pump();
  send('settings:changed', publicSettings());
}
// Passes the current configuration to the update process (also switches it off)
function syncConfigure() {
  if (!settings.syncDir) { syncStatus = { on: false }; if (updater) updaterCall('syncConfig', { dir: '' }).catch(() => {}); return; }
  updaterCall('syncConfig', syncCfg()).catch(() => {});
}
/* ---------- Synchronisation through WordPress (plugin 'CastSpace Sync for WordPress') ---------- */
// Runs in the update process like the synchronisation through a folder (a second instance of sync.js with the store of wpsync.js); here:
// the registration, the keys of this device (encrypted with the key store of the system, like the gpodder password) and the state.
// Registration: address, user name and password -> the update process derives the keys, creates the key pair of the device and a
// registration code, which the user enters on the plugin's page in WordPress; until then the state is 'pending' (the code is kept here
// in memory to show it again). The password is not stored: only the keys derived from it.
let wpStatus = { on: false }, wpCode = null, wpSecretCache = null;
const wpSecret = () => {
  const v = settings.wpSecret || '';
  if (!v) return null;
  if (wpSecretCache && wpSecretCache.v === v) return wpSecretCache.o;
  let o = null; try { o = JSON.parse(gpDecrypt(v)); } catch { /* key store not available any more: register anew */ }
  wpSecretCache = { v, o }; return o;
};
function wpCfg() {
  const sec = settings.wpUrl && settings.wpUser ? wpSecret() : null;
  if (!sec || !sec.priv || !sec.enc) return null;
  return { base: settings.wpUrl, user: settings.wpUser, deviceId: settings.deviceId, deviceName: os.hostname().replace(/\.local$/i, ''), version: app.getVersion(),
    settings: syncSettingsData(), secret: { priv: sec.priv, enc: sec.enc } };
}
// State for the UI: the state of the update process and the registration code while waiting for it
const wpPublic = () => ({ ...wpStatus, code: wpCode && wpCode.expires > Date.now() ? wpCode : null });
function wpConfigure() {
  const cfg = wpCfg();
  if (!cfg) { wpStatus = { on: false }; wpCode = null; if (updater) updaterCall('wpConfig', { cfg: null }).catch(() => {}); return; }
  updaterCall('wpConfig', { cfg }).catch(() => {});
}
// Registers this device (p = { url, user, password }). Answer: { status } with the code, or { error } (code of wpsync.js / the plugin).
async function wpConnect(p) {
  try {
    const r = await updaterCall('wpRegister', { p: { url: String(p.url || ''), user: String(p.user || '').trim(), password: String(p.password || ''),
      deviceId: settings.deviceId, name: os.hostname().replace(/\.local$/i, ''), platform: process.platform, app: 'Podiverse ' + app.getVersion() } });
    setSettings({ wpUrl: r.base, wpUser: r.user, wpSecret: gpSeal(JSON.stringify(r.secret)) });
    wpCode = { code: r.code, expires: r.expires };
    wpStatus = { on: true, kind: 'wp', state: 'pending', base: r.base, user: r.user, devices: [] };
    wpConfigure();
    return { status: wpPublic(), settings: publicSettings() };
  } catch (e) { return { error: String(e.message || e) }; }
}
// New password (it was changed in WordPress): the device proves it and keeps the new key of the data
async function wpRepass(password) {
  try {
    const enc = await updaterCall('wpRepass', { password: String(password || '') });
    const sec = wpSecret();
    setSettings({ wpSecret: gpSeal(JSON.stringify({ ...sec, enc })) });
    return { status: wpPublic() };
  } catch (e) { return { error: String(e.message || e) }; }
}
// Switches the synchronisation through WordPress off; the device leaves (it is removed from the list in WordPress)
async function wpOff() {
  if (updater && wpCfg()) await Promise.race([updaterCall('wpLeave', {}), new Promise((r) => setTimeout(r, 5000))]).catch(() => {});
  setSettings({ wpUrl: '', wpUser: '', wpSecret: '' });
  wpStatus = { on: false }; wpCode = null;
  if (updater) updaterCall('wpConfig', { cfg: null }).catch(() => {});
  return { status: wpPublic(), settings: publicSettings() };
}
// Values of other devices were taken over: reload the views; downloads of episodes that became played may be deleted (setting
// 'delete after playing'); the UI updates the position of the loaded episode (see 'sync:applied' in app.js)
function syncApplied(m) {
  for (const id of m.played || []) autoDeleteAfterPlay(id);
  dataChanged('sync');
  send('sync:applied', { eps: m.eps || [] });
}
// Folders of the sync services found on this computer, offered as quick choices in the settings: [{ kind, path, label }]. Looked for:
//   iCloud Drive  macOS: ~/Library/Mobile Documents/com~apple~CloudDocs; Windows: ~/iCloudDrive
//   OneDrive      macOS: ~/Library/CloudStorage/OneDrive-*; Windows: the folders in %OneDrive%, %OneDriveConsumer%, %OneDriveCommercial%
//   Dropbox       the paths in the Dropbox configuration (info.json: personal and business account), ~/Library/CloudStorage/Dropbox*, ~/Dropbox
//   Google Drive  macOS: ~/Library/CloudStorage/GoogleDrive-<account>/<My Drive>; Windows: the drive of 'Google Drive for desktop'
//                 (<letter>:\My Drive) or its mirrored folder ~/My Drive
//   Nextcloud, ownCloud and services based on them such as sciebo: the sync folders in the configuration file of their desktop client,
//                 ~/Library/CloudStorage/<name>-*, ~/Nextcloud, ~/sciebo, ~/ownCloud
// Uses asynchronous file access only (a drive letter of a disconnected network drive must not block the program). The last result is kept
// (lastCandidates): only these paths may be chosen without the folder dialog.
const SERVICE_NAMES = { icloud: 'iCloud Drive', onedrive: 'OneDrive', dropbox: 'Dropbox', gdrive: 'Google Drive', nextcloud: 'Nextcloud', sciebo: 'sciebo', owncloud: 'ownCloud' };
let lastCandidates = [];
async function syncCandidates() {
  const fsp = fs.promises, home = os.homedir(), env = process.env, found = [];
  const isDir = async (p) => { try { return !!p && (await fsp.stat(p)).isDirectory(); } catch { return false; } };
  const ls = async (p) => { try { return (await fsp.readdir(p, { withFileTypes: true })).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name); } catch { return []; } };
  const read = async (p) => { try { return await fsp.readFile(p, 'utf8'); } catch { return null; } };
  // detail = account or variant (shown only if a service is found more than once)
  const add = async (kind, p, detail) => { if (await isDir(p)) found.push({ kind, path: path.resolve(p), detail: detail || '' }); };
  // The root folder of a Google Drive account ('My Drive' - its name depends on the language)
  const gdriveRoot = async (base) => {
    const ds = await ls(base);
    const pick = ds.find((n) => /^(My Drive|Meine Ablage)$/i.test(n)) || ds.find((n) => !/shared drives|geteilte ablagen|computers|computer/i.test(n));
    return pick ? path.join(base, pick) : null;
  };
  // Sync folders of a Nextcloud/ownCloud/sciebo desktop client from its configuration file (lines like 0\Folders\1\localPath=/home/x/Nextcloud/)
  const clientFolders = async (file) => { const t = await read(file); return t ? [...t.matchAll(/^\d+\\Folders(?:WithPlaceholders)?\\\d+\\localPath=(.+)$/gm)].map((m) => m[1].trim()) : []; };
  const cloudKind = (name, fallback) => (/sciebo/i.test(name) ? 'sciebo' : /owncloud/i.test(name) ? 'owncloud' : /nextcloud/i.test(name) ? 'nextcloud' : fallback);
  // Dropbox: info.json names the folders of the personal and the business account
  for (const f of [path.join(home, '.dropbox', 'info.json'), env.APPDATA && path.join(env.APPDATA, 'Dropbox', 'info.json'), env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Dropbox', 'info.json')]) {
    if (!f) continue;
    try { const j = JSON.parse(await read(f)); for (const k of ['personal', 'business']) if (j[k] && j[k].path) await add('dropbox', j[k].path, k === 'business' ? 'Business' : ''); } catch { /* no Dropbox */ }
  }
  // Configuration folders of the Nextcloud/ownCloud/sciebo clients
  const cfgDirs = process.platform === 'win32' ? [env.APPDATA, env.LOCALAPPDATA] : process.platform === 'darwin'
    ? [path.join(home, 'Library', 'Preferences'), path.join(home, 'Library', 'Application Support')] : [path.join(home, '.config')];
  for (const base of cfgDirs.filter(Boolean)) {
    for (const [dir, file, kind] of [['Nextcloud', 'nextcloud.cfg', 'nextcloud'], ['sciebo', 'sciebo.cfg', 'sciebo'], ['ownCloud', 'owncloud.cfg', 'owncloud']]) {
      for (const p of await clientFolders(path.join(base, dir, file))) await add(cloudKind(p, kind), p);
    }
  }
  if (process.platform === 'darwin') {
    await add('icloud', path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs'));
    // Services with a File Provider extension appear in ~/Library/CloudStorage as '<Service>-<account>'
    const cs = path.join(home, 'Library', 'CloudStorage');
    for (const n of await ls(cs)) {
      const detail = n.includes('-') ? n.slice(n.indexOf('-') + 1) : '';
      if (/^OneDrive/i.test(n)) await add('onedrive', path.join(cs, n), detail);
      else if (/^Dropbox/i.test(n)) await add('dropbox', path.join(cs, n), detail);
      else if (/^GoogleDrive/i.test(n)) { const r = await gdriveRoot(path.join(cs, n)); if (r) await add('gdrive', r, detail); }
      else if (/^(Nextcloud|ownCloud|sciebo)/i.test(n)) await add(cloudKind(n, 'nextcloud'), path.join(cs, n), detail);
    }
  } else if (process.platform === 'win32') {
    await add('icloud', path.join(home, 'iCloudDrive'));
    for (const [k, d] of [['OneDrive', ''], ['OneDriveConsumer', ''], ['OneDriveCommercial', 'Business']]) await add('onedrive', env[k], d);
    // Google Drive for desktop: a drive (usually G:) with the folder 'My Drive', or a mirrored folder in the user folder
    await Promise.all('DEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(async (l) => {
      const r = await Promise.race([gdriveRoot(l + ':\\'), new Promise((res) => setTimeout(() => res(null), 1500))]);
      if (r && /^(My Drive|Meine Ablage)$/i.test(path.basename(r))) await add('gdrive', r, l + ':');
    }));
    await add('gdrive', path.join(home, 'My Drive')); await add('gdrive', path.join(home, 'Google Drive'));
  } else {
    await add('onedrive', path.join(home, 'OneDrive'));
  }
  // Default folders of Dropbox and the Nextcloud family
  await add('dropbox', path.join(home, 'Dropbox'));
  for (const [n, kind] of [['Nextcloud', 'nextcloud'], ['sciebo', 'sciebo'], ['ownCloud', 'owncloud']]) await add(kind, path.join(home, n));
  // Without duplicates (the same folder found twice); the account is named only if a service occurs more than once
  const out = [];
  for (const c of found) if (!out.some((o) => o.path.toLowerCase() === c.path.toLowerCase())) out.push(c);
  for (const c of out) {
    const same = out.filter((o) => o.kind === c.kind).length > 1;
    const detail = c.detail || (path.basename(c.path) !== SERVICE_NAMES[c.kind] ? path.basename(c.path) : '');
    c.label = SERVICE_NAMES[c.kind] + (same && detail ? ' (' + detail + ')' : '');
  }
  lastCandidates = out;
  return out.map(({ kind, path: p, label }) => ({ kind, path: p, label }));
}
// Switches the synchronisation to the folder 'dir' (its sub folder SYNC_SUB); the folder must be writable
function syncUse(dir) {
  const d = path.basename(dir) === SYNC_SUB ? dir : path.join(dir, SYNC_SUB);
  try { fs.mkdirSync(d, { recursive: true }); fs.accessSync(d, fs.constants.W_OK); } catch (e) { return { error: e.code || 'EACCES' }; }
  setSettings({ syncDir: d });
  syncConfigure();
  return { settings: publicSettings() };
}

/* ---------- Playlists and queue ---------- */
const cleanName = (name) => String(name || '').trim().slice(0, 200) || 'Playlist';
// Creates a playlist with the episodes 'ids' (in this order); returns its id
function createPlaylist(name, ids) {
  const now = Date.now();
  return DB.tx(db, () => {
    const id = Number(run('INSERT INTO playlists(name, created_at, updated_at, uid) VALUES(?, ?, ?, ?)', cleanName(name), now, now, crypto.randomBytes(16).toString('hex')).lastInsertRowid);
    const ins = db.prepare('INSERT OR IGNORE INTO playlist_items(playlist_id, episode_id, ord) VALUES(?, ?, ?)');
    ids.forEach((e, i) => ins.run(id, Number(e), i + 1));
    return id;
  });
}
// Covers of the podcasts in a playlist (for its picture), in the order of their first episode in the list: at most 16; with more than
// 16 podcasts the first 15 and more = true (the UI shows '…' as the 16th)
function playlistCovers(id) {
  const imgs = all(`SELECT COALESCE(s.image_url, MIN(e.image_url)) AS img, MIN(i.ord) AS o FROM playlist_items i JOIN episodes e ON e.id = i.episode_id
    JOIN shows s ON s.id = e.show_id WHERE i.playlist_id = ? GROUP BY s.id ORDER BY o`, id).map((r) => r.img || '');
  return imgs.length > 16 ? { covers: imgs.slice(0, 15), more: true } : { covers: imgs, more: false };
}
// Moves the entry with the episode 'epId' in an ordered table (queue or playlist_items of the playlist 'pid'): to = 'up' | 'down' | 'top' |
// 'bottom' or the new index (drag and drop). The order is rewritten as 1, 2, 3, ... Returns true if something moved.
function moveIn(table, ordCol, epCol, epId, to, pid) {
  const where = pid == null ? '' : ' WHERE playlist_id = ' + Number(pid);
  const ids = all(`SELECT ${epCol} AS e FROM ${table}${where} ORDER BY ${ordCol}`).map((r) => r.e);
  const i = ids.indexOf(Number(epId)); if (i < 0) return false;
  const j = typeof to === 'number' && Number.isInteger(to) ? Math.max(0, Math.min(ids.length - 1, to)) // (drag and drop: the new index)
    : to === 'up' ? i - 1 : to === 'down' ? i + 1 : to === 'top' ? 0 : to === 'bottom' ? ids.length - 1 : i;
  if (j < 0 || j >= ids.length || j === i) return false;
  ids.splice(j, 0, ids.splice(i, 1)[0]);
  DB.tx(db, () => {
    if (table === 'queue') { run('DELETE FROM queue'); ids.forEach((e, k) => run('INSERT INTO queue(ord, episode_id) VALUES(?, ?)', k + 1, e)); }
    else ids.forEach((e, k) => run('UPDATE playlist_items SET ord=? WHERE playlist_id=? AND episode_id=?', k + 1, pid, e));
  });
  return true;
}

// Loads a feed and stores it (opts.subscribe = also subscribe; duplicates are checked first). Without subscribe only a preview show is created.
const loadFeed = (url, opts = {}) => updaterCall('load', { url: String(url || ''), opts });
// Updates a single show (force: not conditional, also an unchanged feed is read)
const refreshShow = (id, force) => updaterCall('refresh', { show: id, force: !!force });

// Fetch at most 6 feeds at the same time (OPML analysis and import in the main process; the update process has its own limit)
const feedLimit = limiter(6);
// Prevents two full updates from running at the same time: a second call waits for the running one (refreshRun) - so that e.g. pull to
// refresh during the update at startup keeps its arrow turning until that update is finished
let refreshing = false, refreshRun = null;
// Updates all subscribed shows (the ones not updated for the longest time first) and reports progress to the UI.
// The time is remembered so that the interval in autoRefreshTick counts correctly. Individual broken feeds do not abort anything.
// Permanently unreachable shows (see isDead) are skipped at startup (startup = true) and otherwise tried at most once a day
// (a margin of one hour keeps a daily update interval from skipping them every second day).
function refreshAll(force = false, opts = {}) {
  if (refreshing && refreshRun) return refreshRun;
  refreshRun = doRefreshAll(force, opts).finally(() => { refreshRun = null; });
  return refreshRun;
}
async function doRefreshAll(force, { startup = false } = {}) {
  refreshing = true;
  setSettings({ prevRefresh: settings.lastRefresh, lastRefresh: Date.now() });
  const now = Date.now();
  const ids = db.prepare('SELECT id, fail_count, first_fail, last_fail, fail_perm FROM shows WHERE subscribed=1 ORDER BY last_refresh IS NOT NULL, last_refresh').all()
    .filter((r) => !isDead(r, now) || (!startup && now - (r.last_fail || 0) >= 23 * 3600e3)).map((r) => r.id);
  // The update process works through the list (at most 6 feeds at a time) and reports its progress
  send('refresh:state', { running: true, done: 0, total: ids.length });
  upProgress = (p) => send('refresh:state', { running: true, done: p.done, total: p.total });
  try { await updaterCall('refreshAll', { ids, force: !!force }); } catch { /* the update process stopped: the next update starts it again */ }
  upProgress = null;
  refreshing = false;
  flushNewEpisodes();
  send('refresh:state', { running: false, done: ids.length, total: ids.length });
  dataChanged('feeds');
}

// Cover images are downloaded once, resized to at most 480 px width and stored as JPEG in the data folder -
// so even a very large number of podcasts stays smooth and saves memory.
/* ---------- Artwork cache (resized, on disk) ---------- */
// Load at most 4 images at the same time
const artLimit = limiter(4);
// Downloads already in progress (file -> promise) so that the same image is not loaded several times in parallel
const artInflight = new Map();
// Covers that could not be loaded (url -> time): they are not requested again for an hour, so that broken addresses do not cost
// a download attempt every time a view shows them
const artFailed = new Map();
const ART_RETRY_MS = 3600e3;
// Makes sure the cover 'url' exists as file 'file' in the cache (download, resize, store atomically via .tmp + rename).
// The main process only downloads and stores. Decoding and resizing a cover (often 1400-3000 pixels) takes 50-150 ms; done here it
// blocked the whole program while a view loaded many new covers at once. So the UI resizes it in a background thread (see resizeArt);
// if that does not answer, the original image is stored.
function ensureArt(url, file) {
  if (artInflight.has(file)) return artInflight.get(file);
  const failedAt = artFailed.get(url);
  if (failedAt && Date.now() - failedAt < ART_RETRY_MS) return Promise.reject(new Error('recently failed'));
  const p = artLimit(async () => {
    try {
      const res = await fetchWithTimeout(url, { headers: { 'User-Agent': UA } }, 20000);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const orig = Buffer.from(await res.arrayBuffer());
      const buf = (await resizeArt(orig)) || orig;
      await fs.promises.writeFile(file + '.tmp', buf);
      await fs.promises.rename(file + '.tmp', file);
      artFailed.delete(url);
    } catch (e) { artFailed.set(url, Date.now()); if (artFailed.size > 2000) artFailed.clear(); throw e; }
  }).finally(() => artInflight.delete(file));
  artInflight.set(file, p);
  return p;
}
// Asks the UI to resize an image (art:resize -> Web Worker renderer/artworker.js -> art:done). Resolves to the JPEG (at most 480 pixels
// wide), or to null if the image is small enough already, cannot be decoded or no answer arrives within 15 seconds.
let artJob = 0;
const artJobs = new Map();
function resizeArt(buf) {
  if (!win || win.isDestroyed()) return Promise.resolve(null);
  return new Promise((resolve) => {
    const id = ++artJob;
    const timer = setTimeout(() => { artJobs.delete(id); resolve(null); }, 15000);
    artJobs.set(id, (out) => { clearTimeout(timer); artJobs.delete(id); resolve(out); });
    win.webContents.send('art:resize', { id, data: new Uint8Array(buf) });
  });
}

// Download management: queue with adjustable parallelism, progress, cancel, delete
/* ---------- Downloads ---------- */
// Characters that must not appear in a folder name, taken together for all systems so that the folders look the same everywhere
// and can be moved between systems:
//   Windows: \ / : * ? " < > | and control characters (code 0-31)
//   macOS:   / and : (the Finder shows ':' as '/'), Linux: only / and the NUL character - both are covered by the Windows list
const BAD_FOLDER_CHARS = /[\\/:*?"<>|\u0000-\u001f]/;
// Windows device names that cannot be used as folder names
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
// Longest folder name in bytes (UTF-8). Linux, macOS and Windows allow 255 bytes/characters per name; this leaves room for the system
// and for names with many multi-byte characters (e.g. Chinese or emoji).
const MAX_FOLDER_BYTES = 200;
// Turns a podcast name into the name of its download folder. Every character that is not allowed in a folder name is replaced by a
// space - except that no double space is created: if the character stands next to a space, at the beginning or at the end of the
// name, it is simply removed, and if that makes two spaces meet (one before and one after the removed character), one of them is dropped.
// Other existing double spaces stay as they are. Further rules for all systems: leading dots (hidden folders on macOS/Linux, and the names
// '.' and '..') and leading/trailing spaces and trailing dots (not allowed on Windows) are cut off, reserved Windows device names get an
// underscore, the name is shortened to MAX_FOLDER_BYTES, and an empty result becomes 'Podcast'.
// Examples: 'A: B' -> 'A B', 'A:B' -> 'A B', 'News?' -> 'News', 'Tales / Part 2' -> 'Tales Part 2', '.hidden' -> 'hidden'.
function folderName(title) {
  const name = String(title || '');
  let out = '';
  for (let i = 0; i < name.length; i++) {
    const ch = name[i];
    if (!BAD_FOLDER_CHARS.test(ch)) { out += ch; continue; }
    const atEnd = i === name.length - 1, nextIsSpace = name[i + 1] === ' ';
    const afterSpace = out === '' || out.endsWith(' ');
    if (afterSpace || atEnd || nextIsSpace) {
      if (afterSpace && nextIsSpace) i++; // the space after the removed character would be a second one: drop it
      continue; // only remove the character
    }
    out += ' ';
  }
  out = out.replace(/^[. ]+/, '');
  const chars = Array.from(out);
  while (chars.length && Buffer.byteLength(chars.join('')) > MAX_FOLDER_BYTES) chars.pop();
  out = chars.join('').replace(/[. ]+$/, '');
  if (!out) out = 'Podcast';
  if (RESERVED_NAMES.test(out)) out += '_';
  return out;
}
// Removes a download folder if it is empty (a folder that still contains files is left alone); never touches the download root itself
function removeIfEmpty(dir) {
  if (path.resolve(dir) === path.resolve(dlDir()) || path.resolve(dir) === path.resolve(dirs.downloads)) return;
  fs.promises.rmdir(dir).catch(() => { /* not empty or already gone */ });
}
/* ---------- System integration (all platforms) ---------- */
// Progress of all running downloads on the taskbar button (Windows), the Dock icon (macOS) or the launcher (Linux, where supported):
// share of the received bytes; 'indeterminate' while sizes are unknown; removed when nothing is downloading any more.
function showDlProgress() {
  if (!win || win.isDestroyed()) return;
  let rec = 0, tot = 0, unknown = false;
  for (const st of dl.active.values()) { if (st.total) { rec += st.received; tot += st.total; } else unknown = true; }
  if (!dl.active.size) win.setProgressBar(-1);
  else if (tot) win.setProgressBar(Math.min(1, rec / tot));
  else win.setProgressBar(2, { mode: unknown ? 'indeterminate' : 'normal' });
}
// While an episode plays or downloads are running, the computer must not go to sleep (the screen may still turn off).
// playing is reported by the UI (app:playing).
let playing = false, blockerId = null;
function keepAwake() {
  const need = playing || dl.active.size > 0;
  if (need && blockerId === null) blockerId = powerSaveBlocker.start('prevent-app-suspension');
  else if (!need && blockerId !== null) { powerSaveBlocker.stop(blockerId); blockerId = null; }
}

// dl.active: running/waiting downloads (episode id -> state + AbortController for cancelling)
// Files are stored in a sub folder per podcast: <download folder>/<podcast name>/<episode id>.<extension>
const dl = {
  limit: limiter(() => settings.dlParallel),
  active: new Map(), // id -> {ac, received, total}
  // Queue the download of an episode (ignores episodes that are already downloaded or in progress)
  start(id) {
    const ep = db.prepare('SELECT e.id, e.audio_url, e.dl_state, s.title AS show_title FROM episodes e JOIN shows s ON s.id = e.show_id WHERE e.id=?').get(id);
    if (!ep || ep.dl_state === 'done' || this.active.has(id)) return;
    const ac = new AbortController();
    const st = { ac, received: 0, total: 0, state: 'queued' };
    this.active.set(id, st);
    db.prepare("UPDATE episodes SET dl_state='queued' WHERE id=?").run(id);
    send('dl:state', { id, state: 'queued' });
    dataChanged('dl'); // lets the Downloads view (which lists running downloads too) pick the new entry up
    this.limit(() => this.run(id, ep.audio_url, st, ep.show_title)).catch(() => {});
    showDlProgress(); keepAwake();
  },
  // Runs a download: streams the file through a counting stage (progress messages at most every 250 ms) into a .part file
  // and renames it when done. The file goes into the podcast's own sub folder (see folderName). On error/cancel the partial file is deleted.
  async run(id, url, st, showTitle) {
    if (st.ac.signal.aborted) return this.finish(id, 'cancel');
    st.state = 'downloading';
    db.prepare("UPDATE episodes SET dl_state='downloading' WHERE id=?").run(id);
    send('dl:state', { id, state: 'downloading', received: 0, total: 0 });
    let part = null;
    try {
      const res = await net.fetch(url, { headers: { 'User-Agent': UA }, signal: st.ac.signal, redirect: 'follow' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      st.total = Number(res.headers.get('content-length')) || 0;
      // Determine the file extension: from the URL, otherwise from the server's Content-Type
      let ext = path.extname(new URL(res.url || url).pathname).toLowerCase();
      if (!MIME[ext]) {
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        ext = ct.includes('mpeg') ? '.mp3' : ct.includes('mp4') ? (ct.startsWith('video') ? '.mp4' : '.m4a') : ct.includes('webm') ? '.webm' : ct.includes('ogg') ? '.ogg' : '.mp3';
      }
      const dir = path.join(dlDir(), folderName(showTitle));
      await fs.promises.mkdir(dir, { recursive: true });
      const final = path.join(dir, id + ext);
      part = final + '.part';
      let last = 0;
      const counter = new Transform({
        transform: (chunk, _e, cb) => {
          st.received += chunk.length;
          const t = Date.now();
          if (t - last > 250) { last = t; send('dl:progress', { id, received: st.received, total: st.total }); showDlProgress(); }
          cb(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body), counter, fs.createWriteStream(part), { signal: st.ac.signal });
      await fs.promises.rename(part, final);
      // An episode that was already played when it is downloaded is kept (dl_keep = 1): it must not vanish by the automatic deletion
      db.prepare("UPDATE episodes SET dl_state='done', dl_path=?, dl_size=?, dl_at=?, dl_keep=CASE WHEN played=1 THEN 1 ELSE dl_keep END WHERE id=?").run(final, st.received, Date.now(), id);
      this.finish(id, 'done');
      scheduleDlRules();
    } catch (e) {
      if (part) fs.promises.unlink(part).catch(() => {}).then(() => removeIfEmpty(path.dirname(part)));
      this.finish(id, st.ac.signal.aborted ? 'cancel' : 'error', String(e.message || e));
    }
  },
  // Cleans up after a download ends, sets the state in the database and informs the UI
  finish(id, result, error) {
    this.active.delete(id);
    showDlProgress(); keepAwake();
    if (result !== 'done') db.prepare('UPDATE episodes SET dl_state=NULL WHERE id=?').run(id);
    send('dl:state', { id, state: result === 'done' ? 'done' : result === 'error' ? 'error' : null, error });
    dataChanged('dl');
  },
  // Cancel a running/waiting download
  cancel(id) { const a = this.active.get(id); if (a) a.ac.abort(); },
  // Delete the downloaded file and reset the download state of the episode
  remove(id) {
    const ep = db.prepare('SELECT dl_path FROM episodes WHERE id=?').get(id);
    if (ep && ep.dl_path) fs.promises.unlink(ep.dl_path).then(() => removeIfEmpty(path.dirname(ep.dl_path))).catch(() => {});
    db.prepare('UPDATE episodes SET dl_state=NULL, dl_path=NULL, dl_size=NULL, dl_at=NULL, dl_keep=0 WHERE id=?').run(id);
    send('dl:state', { id, state: null });
    dataChanged('dl');
  },
};

// Deletes the download of an episode that has been played - but only if the setting 'delete after playing' is on (at once; with a number
// of days the download rules delete it later), the episode is downloaded and the user did not mark it to be kept (dl_keep).
function autoDeleteAfterPlay(id) {
  if (!settings.autoDeleteDl) return;
  if (settings.autoDeleteDays > 0) { scheduleDlRules(); return; } // (deleted later by the download rules)
  const ep = db.prepare('SELECT dl_state, dl_keep FROM episodes WHERE id=?').get(id);
  if (ep && ep.dl_state === 'done' && !ep.dl_keep) dl.remove(id);
}

/* ---------- Download rules ---------- */
// Storage rules (applied after every finished download, after playing, when a setting changes and every 10 minutes):
//   - played downloads are deleted autoDeleteDays days after playing (with 'delete after playing' on)
//   - per podcast only the newest N downloads are kept (dlKeepN, or the podcast's own number shows.dl_keep_n)
//   - storage limit (dlMaxGB): above it the played downloads are deleted, the longest played first; if that is not enough, automatic
//     downloads wait until there is space again (downloads started by hand always run)
// Never deleted by the rules: downloads marked 'keep' (dl_keep), the episode that is loaded in the player, and - for the number per
// podcast and the storage limit - saved episodes and the ones in 'Up next'.
// Automatic downloads (new episodes of podcasts with automatic downloads) also wait while the connection is metered (dlNoMetered) or the
// time is outside the chosen window (dlTimeOn); waiting episodes are kept in dl-pending.json and start as soon as everything allows it
// (checked every minute).
let currentEp = 0, dlOverLimit = false, dlRulesTimer = null;
function scheduleDlRules() { clearTimeout(dlRulesTimer); dlRulesTimer = setTimeout(() => { applyDlRules().catch(() => {}); }, 1500); }
async function applyDlRules() {
  if (!db) return;
  const now = Date.now(), del = new Set();
  const inQueue = new Set(all('SELECT episode_id AS id FROM queue').map((r) => r.id));
  if (settings.autoDeleteDl && settings.autoDeleteDays > 0) {
    all("SELECT id FROM episodes WHERE dl_state='done' AND played=1 AND dl_keep=0 AND played_ts > 0 AND played_ts < ?", now - settings.autoDeleteDays * 864e5)
      .forEach((r) => { if (r.id !== currentEp) del.add(r.id); });
  }
  const rows = all(`SELECT e.id, e.show_id, e.saved, e.dl_keep, e.dl_size, e.played, e.played_ts, COALESCE(s.dl_keep_n, ?) AS n FROM episodes e
    JOIN shows s ON s.id = e.show_id WHERE e.dl_state='done' ORDER BY e.show_id, e.pub_date DESC, e.id DESC`, settings.dlKeepN);
  const kept = (r) => r.dl_keep || r.saved || r.id === currentEp || inQueue.has(r.id);
  let show = null, rank = 0;
  for (const r of rows) {
    if (r.show_id !== show) { show = r.show_id; rank = 0; }
    rank++;
    if (r.n > 0 && rank > r.n && !kept(r)) del.add(r.id);
  }
  dlOverLimit = false;
  if (settings.dlMaxGB > 0) {
    const limit = settings.dlMaxGB * 1e9;
    let total = rows.reduce((a, r) => a + (del.has(r.id) ? 0 : r.dl_size || 0), 0);
    for (const r of rows.filter((x) => x.played && !del.has(x.id) && !kept(x)).sort((a, b) => a.played_ts - b.played_ts)) {
      if (total <= limit) break;
      del.add(r.id); total -= r.dl_size || 0;
    }
    dlOverLimit = total > limit;
  }
  for (const id of del) if (!dl.active.has(id)) dl.remove(id);
  if (!dlOverLimit) pumpPending();
}
// Automatic downloads that wait (see above)
const pendingFile = () => path.join(app.getPath('userData'), 'dl-pending.json');
let dlPending = null;
function pendingIds() {
  if (!dlPending) { try { dlPending = new Set(JSON.parse(fs.readFileSync(pendingFile(), 'utf8')).filter(Number.isInteger)); } catch { dlPending = new Set(); } }
  return dlPending;
}
function savePending() { try { fs.writeFileSync(pendingFile(), JSON.stringify([...pendingIds()].slice(-300))); } catch { /* not writable */ } }
// Minutes of the day of 'HH:MM'
const minutes = (hm) => { const [a, b] = hm.split(':').map(Number); return a * 60 + b; };
function inDlWindow(d = new Date()) {
  if (!settings.dlTimeOn) return true;
  const m = d.getHours() * 60 + d.getMinutes(), from = minutes(settings.dlFrom), to = minutes(settings.dlTo);
  return from === to || (from < to ? m >= from && m < to : m >= from || m < to);
}
// Why automatic downloads wait right now: 'time', 'limit', 'metered' or '' (they may run)
async function autoDlBlock() {
  if (!inDlWindow()) return 'time';
  if (dlOverLimit) return 'limit';
  if (settings.dlNoMetered && (await connectionKind()) === 'metered') return 'metered';
  return '';
}
function autoDownload(ids) {
  const p = pendingIds();
  for (const id of ids) if (Number.isInteger(id)) p.add(id);
  savePending(); pumpPending();
}
let pumping = false;
async function pumpPending() {
  const p = pendingIds();
  if (pumping || !p.size || !db) return;
  pumping = true;
  try {
    if (await autoDlBlock()) return;
    for (const id of [...p]) { p.delete(id); dl.start(id); }
    savePending();
  } finally { pumping = false; }
}

// Search and charts via the public iTunes Search API (no sign-in needed)
/* ---------- Discover (iTunes Search API) ---------- */
// Top-level podcast categories (genre ids of the Apple directory) that the charts can be restricted to
const GENRE_IDS = [1301, 1321, 1303, 1304, 1483, 1511, 1487, 1512, 1305, 1502, 1310, 1489, 1314, 1533, 1324, 1545, 1318, 1488, 1309];
// Converts an iTunes record into the internal format { id, title, author, image, feedUrl, genreIds, episodes, released }
// (genreIds = categories incl. sub categories, episodes = number of episodes, released = date of the newest episode in ms)
function mapITunes(r) {
  return { id: r.collectionId, title: r.collectionName || r.trackName, author: r.artistName, image: r.artworkUrl600 || r.artworkUrl100, feedUrl: r.feedUrl,
    genreIds: (r.genreIds || []).map(Number), episodes: r.trackCount || 0, released: r.releaseDate ? Date.parse(r.releaseDate) || 0 : 0 };
}
// Country code of the system (for country-specific charts/search), default 'de'
const country = () => (app.getLocaleCountryCode() || 'DE').toLowerCase();
// Validates a country code received from the UI (two letters), otherwise the system country is used
const validCountry = (c) => (/^[a-z]{2}$/i.test(String(c || '')) ? String(c).toLowerCase() : country());
// Cache of the charts per country and category (valid for 1 hour): key 'country|genre' -> { t, v }
const topCache = new Map();
// Loads the top 200 podcasts of a country (optionally of one category) and resolves their feed URLs and details via iTunes lookup
// (100 ids per request). The order of the chart is kept.
async function topCharts(c, genre) {
  const key = c + '|' + genre;
  const hit = topCache.get(key);
  if (hit && Date.now() - hit.t < 3600e3) return hit.v;
  const a = await fetchWithTimeout(`https://itunes.apple.com/${c}/rss/toppodcasts/limit=200${genre ? '/genre=' + genre : ''}/json`, {}, 20000);
  if (!a.ok) throw new Error('Charts unavailable');
  let entries = (await a.json()).feed.entry || [];
  if (!Array.isArray(entries)) entries = [entries];
  const ids = entries.map((e) => e.id && e.id.attributes && e.id.attributes['im:id']).filter(Boolean);
  const chunks = [];
  for (let i = 0; i < ids.length; i += 100) chunks.push(ids.slice(i, i + 100));
  const found = await Promise.all(chunks.map(async (ch) => {
    const r = await fetchWithTimeout(`https://itunes.apple.com/lookup?id=${ch.join(',')}&country=${c}`, {}, 20000);
    if (!r.ok) throw new Error('Charts unavailable');
    return (await r.json()).results;
  }));
  const byId = new Map(found.flat().map((r) => [String(r.collectionId), r]));
  const v = ids.map((i) => byId.get(String(i))).filter((r) => r && r.feedUrl).map(mapITunes);
  topCache.set(key, { t: Date.now(), v });
  return v;
}
// Recommendations of podcasts that are not subscribed (view 'Recommendations', setting recExternal), from the charts of the Apple directory
// of the system country (Apple and/or Podcast Index, see charts): 'Popular in <category>' for the categories the user listens to most (listening of the last 90 days, without a
// history the categories of the subscriptions; at most 2), then 'Popular podcasts' (all categories). Subscribed podcasts, podcasts the user
// excluded ('do not suggest again') and podcasts already shown in an earlier section are left out. Returns [] when offline.
// Categories of the feeds are the English names of the Apple categories; CAT_GENRES maps them to the genre ids of the charts.
const CAT_GENRES = { 'Arts': 1301, 'Business': 1321, 'Comedy': 1303, 'Education': 1304, 'Fiction': 1483, 'Government': 1511, 'History': 1487,
  'Health & Fitness': 1512, 'Kids & Family': 1305, 'Leisure': 1502, 'Music': 1310, 'News': 1489, 'Religion & Spirituality': 1314, 'Science': 1533,
  'Society & Culture': 1324, 'Sports': 1545, 'Technology': 1318, 'True Crime': 1488, 'TV & Film': 1309 };
const EXT_ROW = 15;
async function externalRecommendations() {
  const since = (() => { const d = new Date(Date.now() - 90 * 864e5); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); })();
  const score = new Map();
  const addCats = (cats, w) => { for (const c of catsOf({ cats })) if (CAT_GENRES[c]) score.set(c, (score.get(c) || 0) + w); };
  for (const r of all('SELECT s.cats, SUM(l.seconds) AS secs FROM listen_log l JOIN shows s ON s.id = l.show_id WHERE l.day >= ? GROUP BY l.show_id', since)) addCats(r.cats, r.secs);
  if (!score.size) for (const r of all('SELECT cats FROM shows WHERE subscribed=1')) addCats(r.cats, 1);
  const top = [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([c]) => c);
  const c = country(), shown = new Set(), out = [];
  const fresh = (list) => visibleResults(list).filter((r) => !r.showId && !shown.has(r.feedUrl)).slice(0, EXT_ROW);
  const add = (sec) => { if (sec.items.length >= 4) { sec.items.forEach((r) => shown.add(r.feedUrl)); out.push(sec); } };
  for (const cat of top) { try { add({ key: 'extCat', genre: CAT_GENRES[cat], items: fresh(await charts(c, CAT_GENRES[cat])) }); } catch { /* offline */ } }
  try { add({ key: 'extTop', items: fresh(await charts(c, 0)) }); } catch { /* offline */ }
  return out;
}
/* ---------- Podcast directories: Apple and Podcast Index ---------- */
// Which directories are used (setting dirSource; Podcast Index only if the program has its key)
const PI = PodcastIndex.create({ fetch: (url, opts) => fetchWithTimeout(url, opts, 20000), userAgent: UA });
const useApple = () => settings.dirSource !== 'pi' || !PI.available();
const usePI = () => settings.dirSource !== 'apple' && PI.available();
// Merges the result lists of the directories: alternately one entry of each list (the order of each list is kept), the same podcast only
// once (same feed address or the same Apple id). Throws only if every source failed.
async function fromSources(jobs) {
  const settled = await Promise.allSettled(jobs.map((j) => j()));
  if (settled.every((x) => x.status === 'rejected')) throw settled[0].reason || new Error('Directory unavailable');
  const lists = settled.map((x) => (x.status === 'fulfilled' ? x.value : []));
  const seenUrl = new Set(), seenId = new Set(), out = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) {
    for (const l of lists) {
      const r = l[i]; if (!r || !r.feedUrl) continue;
      const k = normUrl(r.feedUrl), aid = String(r.itunesId || (r.source === 'pi' ? '' : r.id) || '');
      if (seenUrl.has(k) || (aid && seenId.has(aid))) continue;
      seenUrl.add(k); if (aid) seenId.add(aid);
      out.push(r);
    }
  }
  return out.slice(0, 1000);
}
// Charts of a country (genre 0 = all categories): Apple top charts and/or the trending podcasts of Podcast Index.
// c = 'all': all countries - Apple has no charts across countries, so the charts of several storefronts are merged (ALL_STORES, or with a
// language 'lang' the storefronts of that language, e.g. Germany, Austria and Switzerland for German); Podcast Index gives its worldwide
// trending podcasts (optionally of the language).
const storesOf = (lang) => (lang ? Object.keys(PodcastIndex.LANG_OF).filter((c) => PodcastIndex.LANG_OF[c] === lang) : ALL_STORES);
const appleCharts = (c, genre, lang) => (c === 'all' ? fromSources(storesOf(lang).map((s) => () => topCharts(s, genre))) : topCharts(c, genre));
const charts = (c, genre, lang) => fromSources([useApple() && (() => appleCharts(c, genre, lang)), usePI() && (() => PI.trending(c, genre, lang))].filter(Boolean));
// Search: Apple (fields as chosen) and/or Podcast Index (podcast names and publishers - only if the name field is searched)
const dirSearch = (term, countryCode, fields) => fromSources([
  useApple() && (() => directorySearch(term, countryCode, fields)),
  usePI() && (!fields || fields.name !== false) && (() => PI.search(term)),
].filter(Boolean));
// Prepares a result list for the UI: removes the podcasts the user does not want to be suggested any more, adds the rank (position in
// the list) and showId = id of the subscribed show with the same feed address (null if not subscribed)
function visibleResults(list) {
  const blocked = new Set(all('SELECT feed_url_norm FROM discover_blocked').map((r) => r.feed_url_norm));
  const subs = new Map(all('SELECT id, feed_url FROM shows WHERE subscribed=1').map((s) => [normUrl(s.feed_url), s.id]));
  return list.filter((r) => !blocked.has(normUrl(r.feedUrl))).map((r, i) => ({ ...r, rank: i, showId: subs.get(normUrl(r.feedUrl)) || null }));
}

// Search in the Apple directory. The user chooses which fields are searched (fields = { name, eps, desc }, missing = all three):
//   name = podcast name (attribute titleTerm), desc = podcast description (attribute descriptionTerm),
//   eps  = episode titles (entity podcastEpisode; the hits are turned into their podcasts).
// Apple has no list that spans all countries: every request is answered by the directory of one country (storefront). For the
// option 'all countries' the search therefore asks the directories of several large storefronts and merges the results; because a
// podcast is normally listed in every storefront, this finds podcasts from all countries. Requests are limited to two at a time and
// cached for an hour (the Search API answers too many requests in a short time with errors).
const ALL_STORES = ['us', 'gb', 'de', 'fr', 'es', 'it', 'br', 'jp'];
const itunesLimit = limiter(2);
const searchCache = new Map(); // key 'country|field|term' -> { t, v }
// One request to the Search API (with cache). field = 'name' | 'desc' | 'eps'. If Apple rejects the attribute, the request is repeated
// without it (then the term is searched in all fields of the entity).
async function itunesSearch(term, c, field) {
  const key = c + '|' + field + '|' + term.toLowerCase();
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.t < 3600e3) return hit.v;
  const base = `https://itunes.apple.com/search?media=podcast&limit=200&country=${c}&term=${encodeURIComponent(term)}&entity=${field === 'eps' ? 'podcastEpisode' : 'podcast'}`;
  const attr = { name: 'titleTerm', desc: 'descriptionTerm', eps: 'titleTerm' }[field];
  let r = await itunesLimit(() => fetchWithTimeout(base + '&attribute=' + attr, {}, 20000));
  if (r.status === 400) r = await itunesLimit(() => fetchWithTimeout(base, {}, 20000));
  if (!r.ok) throw new Error('Search unavailable');
  const v = ((await r.json()).results || []).filter((x) => x.feedUrl);
  if (searchCache.size > 300) searchCache.clear();
  searchCache.set(key, { t: Date.now(), v });
  return v;
}
// Turns episode hits into podcast records: the full podcast data (number of episodes, categories, publisher) is looked up by id
// (100 ids per request); if the lookup fails, the data contained in the episode hit is used.
async function podcastsOfEpisodes(eps, c) {
  const ids = [...new Set(eps.map((e) => e.collectionId).filter(Boolean))];
  const byId = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    try {
      const r = await itunesLimit(() => fetchWithTimeout(`https://itunes.apple.com/lookup?id=${ids.slice(i, i + 100).join(',')}&country=${c}`, {}, 20000));
      if (r.ok) for (const x of (await r.json()).results || []) byId.set(x.collectionId, x);
    } catch { /* keep the data of the episode hits */ }
  }
  return ids.map((id) => {
    const full = byId.get(id);
    if (full && full.feedUrl) return full;
    const e = eps.find((x) => x.collectionId === id);
    return { collectionId: id, collectionName: e.collectionName, artistName: e.artistName || '', artworkUrl600: e.artworkUrl600 || e.artworkUrl160, feedUrl: e.feedUrl,
      genreIds: (e.genres || []).map((g) => g && g.id).filter(Boolean), trackCount: 0, releaseDate: e.releaseDate };
  });
}
// The whole search: one request per field and storefront; the results are merged in the order podcast name, description, episode titles
// (and within each field the user's country first), duplicates (same feed address) are dropped. At most 1000 results.
// Throws only if every request failed; single failed requests (e.g. one storefront) are skipped.
async function directorySearch(term, countryCode, fields) {
  const f = fields || {};
  const chosen = ['name', 'desc', 'eps'].filter((k) => f[k] !== false);
  if (!chosen.length || !term) return [];
  const stores = countryCode === 'all' ? [...new Set([country(), ...ALL_STORES])] : [validCountry(countryCode)];
  const jobs = [];
  for (const field of chosen) for (const c of stores) jobs.push({ field, c });
  const settled = await Promise.allSettled(jobs.map(async ({ field, c }) => {
    const res = await itunesSearch(term, c, field);
    return field === 'eps' ? podcastsOfEpisodes(res, c) : res;
  }));
  if (settled.every((x) => x.status === 'rejected')) throw new Error('Search unavailable');
  const seen = new Set(), out = [];
  for (const x of settled) {
    if (x.status !== 'fulfilled') continue;
    for (const r of x.value) {
      const k = normUrl(r.feedUrl);
      if (!r.feedUrl || seen.has(k)) continue;
      seen.add(k); out.push(mapITunes(r));
      if (out.length >= 1000) return out;
    }
  }
  return out;
}

// true once the program quits (macOS: from then on closing the window really closes it)
let quitting = false;

/* ---------- Playback controls outside the window ---------- */
// macOS: Dock menu (right click on the Dock icon) with play/pause and skipping. Windows: buttons in the thumbnail preview of the taskbar
// button (skip back, play/pause, skip forward). Both send the same commands as the menu ('menu:cmd'). The icons of the taskbar buttons
// are drawn by the UI (it already has them as vector graphics) and arrive as PNG data URLs with app:controls.
let controls = { icons: null, playing: false, hasEpisode: false };
function updateControls(update) {
  controls = { ...controls, ...update };
  const L = menuState.labels;
  if (process.platform === 'darwin' && app.dock) {
    app.dock.setMenu(Menu.buildFromTemplate([
      { label: L.playPause, enabled: controls.hasEpisode, click: () => send('menu:cmd', 'playPause') },
      { label: L.back, enabled: controls.hasEpisode, click: () => send('menu:cmd', 'back') },
      { label: L.fwd, enabled: controls.hasEpisode, click: () => send('menu:cmd', 'fwd') },
    ]));
  }
  if (process.platform === 'win32' && win && !win.isDestroyed() && controls.icons) {
    const img = (k) => nativeImage.createFromDataURL(controls.icons[k]);
    const flags = controls.hasEpisode ? [] : ['disabled'];
    win.setThumbarButtons([
      { tooltip: L.back, icon: img('back'), flags, click: () => send('menu:cmd', 'back') },
      { tooltip: L.playPause, icon: img(controls.playing ? 'pause' : 'play'), flags, click: () => send('menu:cmd', 'playPause') },
      { tooltip: L.fwd, icon: img('fwd'), flags, click: () => send('menu:cmd', 'fwd') },
    ]);
  }
}

/* ---------- macOS menu bar ---------- */
// macOS always shows a menu bar. Instead of Electron's standard menu (English, with developer entries such as 'Reload' or 'Toggle
// Developer Tools') Podiverse has its own menu. Its texts come from the UI: after every language change the renderer sends them
// (menu:labels, translated with the files i18n-*.js) together with the switches that show or hide entries (Discover, statistics).
// Until then English texts are used. A click sends 'menu:cmd' with the command name to the renderer, which carries it out like the
// matching button. PODIVERSE_MAC_MENU=1 builds the menu on other systems too (for testing only).
const MAC_MENU = process.platform === 'darwin' || !!process.env.PODIVERSE_MAC_MENU;
const MENU_EN = {
  about: 'About Podiverse', settings: 'Settings…', hide: 'Hide Podiverse', hideOthers: 'Hide Others', showAll: 'Show All', quit: 'Quit Podiverse',
  file: 'File', addFeed: 'Add Feed…', import: 'Import OPML…', export: 'Export OPML…', refresh: 'Refresh All', close: 'Close Window',
  edit: 'Edit', undo: 'Undo', redo: 'Redo', cut: 'Cut', copy: 'Copy', paste: 'Paste', selectAll: 'Select All',
  view: 'View', nowplaying: 'Now Playing', home: 'Recommendations', discover: 'Discover', shows: 'Shows', latest: 'Latest Episodes', playlists: 'Playlists', saved: 'Saved', downloads: 'Downloads', history: 'History', review: 'Year in Review',
  search: 'Search', stats: 'Statistics', fullscreen: 'Enter Full Screen',
  playback: 'Playback', playPause: 'Play/Pause', back: 'Skip Back', fwd: 'Skip Forward',
  window: 'Window', minimize: 'Minimize', zoom: 'Zoom', front: 'Bring All to Front', help: 'Help', helpItem: 'Podiverse Help',
};
let menuState = { labels: MENU_EN, discoverOn: true, homeOn: true, historyOn: true, stats: true, review: false };
function buildMacMenu(update) {
  menuState = { ...menuState, ...update, labels: { ...MENU_EN, ...((update && update.labels) || menuState.labels) } };
  const L = menuState.labels;
  const cmd = (c) => () => send('menu:cmd', c);
  const views = ['nowplaying', 'home', 'discover', 'shows', 'latest', 'playlists', 'saved', 'downloads', 'history']
    .filter((v) => (v !== 'discover' || menuState.discoverOn) && (v !== 'home' || menuState.homeOn) && (v !== 'history' || menuState.historyOn));
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Podiverse', submenu: [
      // (own window of the UI instead of the standard panel: it shows the icon in the chosen color)
      { label: L.about, click: cmd('about') }, { type: 'separator' },
      { label: L.settings, accelerator: 'CmdOrCtrl+,', click: cmd('settings') }, { type: 'separator' },
      { role: 'hide', label: L.hide }, { role: 'hideOthers', label: L.hideOthers }, { role: 'unhide', label: L.showAll }, { type: 'separator' },
      { role: 'quit', label: L.quit },
    ] },
    { label: L.file, submenu: [
      { label: L.addFeed, accelerator: 'CmdOrCtrl+N', click: cmd('addFeed') },
      { label: L.import, click: cmd('import') }, { label: L.export, click: cmd('export') }, { type: 'separator' },
      { label: L.refresh, accelerator: 'CmdOrCtrl+R', click: cmd('refresh') }, { type: 'separator' },
      { role: 'close', label: L.close },
    ] },
    { label: L.edit, submenu: [
      { role: 'undo', label: L.undo }, { role: 'redo', label: L.redo }, { type: 'separator' },
      { role: 'cut', label: L.cut }, { role: 'copy', label: L.copy }, { role: 'paste', label: L.paste }, { role: 'selectAll', label: L.selectAll },
    ] },
    { label: L.view, submenu: [
      ...views.map((v, i) => ({ label: L[v], accelerator: 'CmdOrCtrl+' + (i + 1), click: cmd('nav:' + v) })), { type: 'separator' },
      { label: L.search, accelerator: 'CmdOrCtrl+F', click: cmd('search') },
      ...(menuState.stats ? [{ label: L.stats, click: cmd('stats') }] : []),
      // (the review of the year only from 15 December to 15 January, see reviewYear in app.js)
      ...(menuState.stats && menuState.review ? [{ label: L.review, click: cmd('nav:review') }] : []), { type: 'separator' },
      { role: 'togglefullscreen', label: L.fullscreen },
    ] },
    { label: L.playback, submenu: [
      { label: L.playPause, click: cmd('playPause') },
      { label: L.back, accelerator: 'CmdOrCtrl+Left', click: cmd('back') }, { label: L.fwd, accelerator: 'CmdOrCtrl+Right', click: cmd('fwd') },
    ] },
    { label: L.window, role: 'window', submenu: [
      { role: 'minimize', label: L.minimize }, { role: 'zoom', label: L.zoom }, { type: 'separator' }, { role: 'front', label: L.front },
    ] },
    // (role 'help' gives the menu the search field of macOS)
    { label: L.help, role: 'help', submenu: [{ label: L.helpItem, accelerator: 'CmdOrCtrl+?', click: cmd('help') }] },
  ]));
}

// IPC: answers to requests from the UI (ipcMain.handle). Each function corresponds to an entry in preload.js.
/* ---------- IPC ---------- */
// Registers a request handler. If the database is already closed (e.g. while quitting), null is returned instead of an error.
const handle = (ch, fn) => ipcMain.handle(ch, async (_e, ...a) => {
  if (!db) return null;
  const t0 = performance.now(); lastAct = ch;
  try { return await fn(...a); } finally { const ms = performance.now() - t0; if (ms > 150) perfLog('ipc', ch, ms); }
});
// Shorthands for database queries: get = one row, all = all rows, run = execute (INSERT/UPDATE/DELETE)
const get = (sql, ...p) => db.prepare(sql).get(...p);
const all = (sql, ...p) => db.prepare(sql).all(...p);
const run = (sql, ...p) => db.prepare(sql).run(...p);

/* ---------- OPML: import and export ---------- */

// Selection filter shared by OPML export and import. filter = null means "everything"; otherwise
// { langs: [language codes], cats: [category names] } where '' stands for "unknown" (no language / no category).
// A podcast passes if its language is selected AND at least one of its categories is selected.
// A podcast without categories counts as category '' (unknown). The UI has the same logic (passesFilter in app.js).
function passesFilter(language, cats, filter) {
  if (!filter) return true;
  if (!filter.langs.includes(language || '')) return false;
  const list = cats && cats.length ? cats : [''];
  return list.some((c) => filter.cats.includes(c));
}

// Validates a filter received from the UI: null stays null, otherwise both lists are turned into arrays of strings.
function normalizeFilter(f) {
  if (!f) return null;
  const list = (a) => (Array.isArray(a) ? a.map(String) : []);
  return { langs: list(f.langs), cats: list(f.cats) };
}

// Returns the subscribed shows that match the export filter (see passesFilter), sorted by title.
function exportableShows(filter) {
  const f = normalizeFilter(filter);
  return all('SELECT title, feed_url, language, cats FROM shows WHERE subscribed=1 ORDER BY title COLLATE NOCASE')
    .filter((s) => passesFilter(s.language, catsOf(s), f));
}

// The OPML import runs in three steps so that the user can choose what to import:
//   1. opml:pick     - choose the file and read its feed list (no network access yet)
//   2. opml:analyze  - download every feed once to learn its language and categories (progress is reported to the UI);
//                      opml:retry repeats this for the feeds that failed (on request of the user)
//   3. opml:run      - subscribe to the feeds that match the user's selection
// importSession keeps the state between the steps (one import at a time):
//   { total, entries: [{url, title}] (unique), fileDups, cancelled, items: [analysed new feeds], dup, fail, failed: [{url, title}] (the ones counted in fail) }
let importSession = null;

// Step 2 of the import, for one feed 'o' = { url, title }: loads it and either counts it as already subscribed (session.dup) or adds it to
// session.items; throws if the feed cannot be loaded (e.permanent is set if retrying is pointless). Duplicates are detected on three levels
// so that nothing is subscribed twice:
//   1. the same feed address several times in the file is processed only once (counted as "already subscribed"),
//   2. feeds whose address is already subscribed are skipped without any download,
//   3. after parsing, a feed whose title + author match a subscribed show (same podcast under another URL) is skipped as well.
// Feeds that are new end up in session.items together with their language and categories (analyzeEntries calls this for many feeds).
// Feeds that could not be loaded get a second pass after the first one (temporary problems such as timeouts, rate limits or a
// busy server often disappear on a second try); only the ones that fail again are reported in session.failed (and counted in session.fail)
// so that the UI can show their names. Addresses that are not http(s) URLs are never retried because they cannot work.
// At most 6 feeds are loaded at the same time (feedLimit) so that big files do not overload the network.
async function analyzeOne(session, o) {
  const url = o.url.trim();
  if (!/^https?:\/\//i.test(url)) { const e = new Error('Invalid feed URL'); e.permanent = true; throw e; } // only web addresses (no file:// etc.)
  if (findSubscribedByUrl(url)) { session.dup++; return; }
  const parsed = await parseInWorker((await fetchFeed(url)).text);
  const s = parsed.show;
  if (findSubscribedByUrl(url) || findSubscribedByName(s.title, s.author, null)) session.dup++;
  else session.items.push({ url, title: s.title || o.title, language: s.language || '', cats: s.categories || [] });
}
// Analyses the given entries and stores the result in the session: new feeds are appended to session.items,
// duplicates are counted in session.dup, and session.failed / session.fail are replaced by the entries that still cannot be loaded.
// secondPass: true = failed feeds get a second pass (see above, used for the whole file), false = a single pass only
// (used for the "check again" link of the selection dialog: one click = one attempt).
async function analyzeEntries(session, entries, secondPass) {
  // Runs one pass over a list of entries and returns the ones that failed (with a flag whether a retry makes sense)
  const pass = async (list, retry) => {
    let done = 0;
    const failed = [];
    await Promise.all(list.map((o) => feedLimit(async () => {
      if (session.cancelled) return;
      try { await analyzeOne(session, o); } catch (e) { failed.push({ o, permanent: !!e.permanent, error: String((e && e.message) || e).slice(0, 200) }); }
      send('opml:progress', { done: ++done, total: list.length, retry });
    })));
    return failed;
  };
  const failed1 = await pass(entries, false);
  // Second pass: only the feeds that failed for a reason that might be temporary
  const again = failed1.filter((f) => !f.permanent).map((f) => f.o);
  const failed2 = !secondPass || session.cancelled || !again.length ? [] : await pass(again, true);
  // Without the second pass the feeds of the first pass that failed (for any reason) are the final failures
  const finalFailed = secondPass ? [...failed1.filter((f) => f.permanent), ...failed2] : failed1;
  // error = reason of the last failed attempt (shown next to the name in the selection dialog)
  session.failed = finalFailed.map((f) => ({ url: f.o.url, title: f.o.title || f.o.url, error: f.error }));
  session.fail = session.failed.length;
}
// Step 2 for the whole file: starts from empty results (the file's own duplicates are already counted as "already subscribed")
async function analyzeImport(session) {
  session.items = [];
  session.dup = session.fileDups;
  await analyzeEntries(session, session.entries, true);
}

// The 'Latest episodes' view only shows the episodes of the period chosen in the settings: adds sc.since (earliest publication date in ms,
// 0 = no limit). Computed here and not in the UI so that 'since the last update' always uses the current update time.
function withSince(sc) {
  // 'History': only what was heard after the history was last cleared
  if (sc && sc.kind === 'history') return { ...sc, after: settings.histClear || 0 };
  if (!sc || sc.kind !== 'latest') return sc;
  const ms = LATEST_RANGES[settings.latestRange];
  return { ...sc, since: ms === -1 ? settings.prevRefresh : ms ? Date.now() - ms : 0 };
}

// Worker thread for read-only queries that can take a while in large libraries (src/queryworker.js): the sections of 'Recommendations',
// the search in the subscribed shows and episode lists with a search text. Started on first use; jobs are matched by id. If the worker
// fails, its open jobs are rejected - the caller then runs the query itself (see query()) - and a new one is started next time.
let queryWorker = null, queryJob = 0;
const queryJobs = new Map();
function queryInWorker(op, args) {
  return new Promise((resolve, reject) => {
    if (!queryWorker) {
      queryWorker = new Worker(path.join(__dirname, 'queryworker.js'));
      queryWorker.on('message', ({ id, result, error }) => {
        const j = queryJobs.get(id); queryJobs.delete(id);
        if (j) { if (error) j.reject(new Error(error)); else j.resolve(result); }
      });
      queryWorker.on('error', (e) => { for (const j of queryJobs.values()) j.reject(e); queryJobs.clear(); queryWorker = null; });
    }
    const id = ++queryJob;
    queryJobs.set(id, { resolve, reject });
    queryWorker.postMessage({ id, file: path.join(app.getPath('userData'), 'podiverse.db'), op, args });
  });
}
// Runs a query in the worker thread; if that fails, here (fallback)
async function query(op, args, fallback) {
  try { return await queryInWorker(op, args); }
  catch (e) { console.warn(`query '${op}': worker failed, running in the main process:`, e.message); return fallback(); }
}

// Registers all IPC handlers (once at startup)
function registerIpc() {
  // Subscribed shows for the overview - including the number of new unplayed episodes (since 14 days before subscribing) and the date of the newest episode
  // fail_count > 0 = the last update failed (warning sign on the tile), dead = permanently unreachable (see isDead)
  handle('shows:list', () => all(`SELECT s.id, s.feed_url, s.title, s.author, s.image_url, s.is_video, s.auto_download, s.language, s.cats, s.last_refresh,
      s.fail_count, s.first_fail, s.last_fail, s.fail_perm,
      (SELECT COUNT(*) FROM episodes e WHERE e.show_id=s.id AND e.played=0 AND e.pub_date > s.added_at - 1209600000) AS unplayed,
      (SELECT MAX(pub_date) FROM episodes e WHERE e.show_id=s.id) AS latest
    FROM shows s WHERE s.subscribed=1 ORDER BY latest DESC`).map((s) => ({ ...s, dead: isDead(s) })));
  // Search in the subscribed shows ('Shows' view, see searchShows in db.js) - in the worker thread
  handle('shows:search', (q, fields) => query('searchShows', { q, fields }, () => DB.searchShows(db, q, fields)));
;
  // One show with its episode count (detail page)
  handle('shows:get', (id) => get('SELECT s.*, (SELECT COUNT(*) FROM episodes WHERE show_id=s.id) AS ep_count FROM shows s WHERE id=?', id));
  // Preview of a show by feed URL (without subscribing); if it is already subscribed, the existing one is opened
  handle('shows:preview', async (feedUrl) => {
    const d = findSubscribedByUrl(feedUrl); if (d) return d.id; // already subscribed -> open the existing show
    return (await loadFeed(feedUrl, {})).showId;
  });
  // Subscribes by feed URL; reports duplicate=true if the podcast is already subscribed (then nothing is added)
  handle('shows:subscribe', async (feedUrl) => {
    const r = await loadFeed(feedUrl, { subscribe: true });
    if (!r.duplicate) dataChanged('shows');
    return { showId: r.showId, duplicate: !!r.duplicate, title: r.title || null };
  });
  // Subscribes an already loaded preview show ('Subscribe' button); also checks for duplicates
  handle('shows:subscribeId', (id) => {
    const s = get('SELECT id, title, author, subscribed FROM shows WHERE id=?', id);
    if (!s) return { duplicate: false };
    if (s.subscribed) return { duplicate: true, showId: s.id, title: s.title };
    const d = findSubscribedByName(s.title, s.author, s.id);
    if (d) return { duplicate: true, showId: d.id, title: d.title };
    run('UPDATE shows SET subscribed=1, added_at=? WHERE id=?', Date.now(), id); dataChanged('shows');
    return { duplicate: false, showId: id };
  });
  // Unsubscribes from a show (episodes with a playback position are kept); auto-download is switched off
  handle('shows:unsubscribe', (id) => { run('UPDATE shows SET subscribed=0, auto_download=0 WHERE id=?', id); dataChanged('shows'); });
  // Switches 'Download new episodes automatically' on/off for a show
  handle('shows:setAuto', (id, on) => { run('UPDATE shows SET auto_download=? WHERE id=?', on ? 1 : 0, id); });
  // Updates a single show (id) or all of them (id = null) without a conditional request
  // (a single show is always tried, also if it is permanently unreachable - that is the 'Try again' of the info window)
  handle('shows:refresh', async (id) => { if (id) { try { await refreshShow(id, true); } finally { dataChanged('feeds'); } } else await refreshAll(true); });
  // Id of the newest episode of a show (for the context menu 'Play/Download latest episode')
  handle('shows:latestEp', (id) => { const r = get('SELECT id FROM episodes WHERE show_id=? ORDER BY pub_date DESC, id DESC LIMIT 1', id); return r ? r.id : null; });
  // All details for the podcast info window, including episode count, unplayed episodes, date of the newest episode and whether manual changes exist
  handle('shows:info', (id) => {
    const s = get('SELECT * FROM shows WHERE id=?', id); if (!s) return null;
    const c = get('SELECT COUNT(*) AS n, SUM(played=0) AS u, MAX(pub_date) AS latest FROM episodes WHERE show_id=?', id);
    return { id: s.id, title: s.title, author: s.author || '', description: s.description || '', copyright: s.copyright || '', feed_url: s.feed_url, image_url: s.image_url,
      language: s.language || '', cats: catsOf(s), auto_download: s.auto_download, added_at: s.added_at, last_refresh: s.last_refresh, edited: Object.keys(parseEdits(s.user_edits)).length > 0, ep_count: c.n, unplayed: c.u || 0, latest: c.latest || 0,
      // update state: last successful update (last_refresh), failed attempts since then, last error and whether the show is permanently unreachable
      subscribed: s.subscribed, notify: s.notify, dl_keep_n: s.dl_keep_n ?? null, fail_count: s.fail_count, first_fail: s.first_fail, last_error: s.last_error || '', dead: isDead(s) };
  });
  // Discard manual changes: reload the feed and take over its values (if that fails, nothing is changed)
  handle('shows:resetInfo', async (id) => { const r = await updaterCall('reset', { show: id }); dataChanged('shows'); return r; });
  // Saves information edited by the user (name, publisher, description, copyright, language, categories, auto-download).
  // Deviations from the feed are marked in user_edits so that later feed updates do not overwrite them.
  // Clearing a field gives the value back to the feed.
  handle('shows:update', (id, p) => {
    const s = get('SELECT * FROM shows WHERE id=?', id); if (!s || !p) return false;
    const ed = parseEdits(s.user_edits), set = {};
    for (const f of ['title', 'author', 'description', 'copyright', 'language']) {
      if (typeof p[f] !== 'string') continue;
      let v = p[f].trim().slice(0, f === 'description' ? 8000 : 500);
      if (f === 'language') v = v.toLowerCase().split(/[-_]/)[0].slice(0, 8);
      if (f === 'title' && !v) continue;
      if (v === '') delete ed[f]; else if (v !== (s[f] || '')) ed[f] = true;
      set[f] = v;
    }
    if (Array.isArray(p.cats)) {
      const cats = [...new Set(p.cats.map((c) => String(c).trim().slice(0, 100)).filter(Boolean))].slice(0, 20);
      if (!cats.length) delete ed.cats; else if (JSON.stringify(cats) !== JSON.stringify(catsOf(s))) ed.cats = true;
      set.cats = JSON.stringify(cats);
    }
    if (typeof p.auto_download === 'boolean') set.auto_download = p.auto_download ? 1 : 0;
    if (typeof p.notify === 'boolean') set.notify = p.notify ? 1 : 0;
    if (p.dl_keep_n === null || DL_KEEP.includes(p.dl_keep_n)) { set.dl_keep_n = p.dl_keep_n; scheduleDlRules(); }
    set.user_edits = JSON.stringify(ed);
    const cols = Object.keys(set);
    run(`UPDATE shows SET ${cols.map((c) => c + '=?').join(', ')} WHERE id=?`, ...cols.map((c) => set[c]), id);
    dataChanged('shows');
    return true;
  });

  // Listening statistics: per day and episode the listened time (seconds) is stored (table listen_log)
  // Date as local day 'YYYY-MM-DD' (sortable as text)
  const dayStr = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  // Adds listened seconds to the episode of today (only if statistics are enabled; single reports are capped at 15 minutes)
  handle('stats:add', (epId, seconds) => {
    if (!settings.stats || !Number.isFinite(seconds) || seconds <= 0) return;
    const e = get('SELECT e.id, e.show_id, s.title FROM episodes e JOIN shows s ON s.id=e.show_id WHERE e.id=?', epId); if (!e) return;
    run(`INSERT INTO listen_log(day, episode_id, show_id, show_title, seconds) VALUES(?,?,?,?,?)
      ON CONFLICT(day, episode_id) DO UPDATE SET seconds = seconds + excluded.seconds`, dayStr(new Date()), e.id, e.show_id, e.title, Math.min(seconds, 900));
  });
  // Length of the selectable periods in days (all = since the beginning)
  const PERIOD_DAYS = { '7d': 7, '14d': 14, '1m': 30, '6m': 182, '1y': 365, all: 0 };
  // Computes the statistics for a period: total time, average per day, episodes/podcasts heard, top 5 podcasts and top 5 categories.
  // An episode counts as heard after 5 minutes of listening; episodes shorter than 15 minutes after one third of their length.
  // The listening time of a category is the sum of the listening times of its podcasts (several categories: each counts fully).
  handle('stats:get', (period) => {
    const n = PERIOD_DAYS[period] ?? 7;
    const today = new Date();
    const from = n ? dayStr(new Date(today.getFullYear(), today.getMonth(), today.getDate() - (n - 1))) : '0000-00-00';
    const total = get('SELECT COALESCE(SUM(seconds),0) AS s, MIN(day) AS first FROM listen_log WHERE day >= ?', from);
    let days = n;
    if (!n) { const f = total.first ? new Date(total.first + 'T00:00:00') : today; days = Math.max(1, Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()) - f) / 864e5) + 1); }
    const q = get(`SELECT COUNT(*) AS eps, COUNT(DISTINCT show_id) AS pods FROM (SELECT l.episode_id, l.show_id FROM listen_log l LEFT JOIN episodes e ON e.id = l.episode_id
      WHERE l.day >= ? GROUP BY l.episode_id HAVING SUM(l.seconds) >= CASE WHEN e.duration > 0 AND e.duration < 900 THEN e.duration / 3.0 ELSE 300 END)`, from);
    const byShow = all(`SELECT l.show_id AS id, MAX(l.show_title) AS st, SUM(l.seconds) AS secs, s.title, s.cats
      FROM listen_log l LEFT JOIN shows s ON s.id = l.show_id WHERE l.day >= ? GROUP BY l.show_id ORDER BY secs DESC`, from);
    const cat = new Map();
    for (const r of byShow) for (const c of (r.title ? catsOf(r) : [])) cat.set(c, (cat.get(c) || 0) + r.secs);
    return { seconds: total.s, days, avg: total.s / days, episodes: q.eps, podcasts: q.pods,
      topShows: byShow.slice(0, 5).map((r) => ({ id: r.id, title: r.title || r.st || '?', seconds: r.secs })),
      topCats: [...cat].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, seconds]) => ({ name, seconds })) };
  });
  // 'History': removing one episode (it comes back when it is heard again: hist_hide keeps the time of the playback it hides) and
  // clearing the whole history (everything heard before now)
  handle('history:remove', (id) => { run('UPDATE episodes SET hist_hide = COALESCE(last_played, 0) WHERE id=?', id); dataChanged('eps'); });
  handle('history:clear', () => { setSettings({ histClear: Date.now() }); dataChanged('eps'); return publicSettings(); });

  // Review of the year (from 15 December to 15 January, only with statistics on): the listening of one calendar year from listen_log.
  // Returns null without listening in that year.
  handle('stats:review', (year) => {
    year = Number(year);
    if (!settings.stats || !Number.isInteger(year) || year < 2000 || year > 9999) return null;
    const from = year + '-01-01', to = year + '-12-31';
    const total = get('SELECT COALESCE(SUM(seconds),0) AS s, COUNT(DISTINCT day) AS days FROM listen_log WHERE day BETWEEN ? AND ?', from, to);
    if (!(total.s > 0)) return null;
    const heard = get(`SELECT COUNT(*) AS eps, COUNT(DISTINCT show_id) AS pods FROM (SELECT l.episode_id, l.show_id FROM listen_log l LEFT JOIN episodes e ON e.id = l.episode_id
      WHERE l.day BETWEEN ? AND ? GROUP BY l.episode_id HAVING SUM(l.seconds) >= CASE WHEN e.duration > 0 AND e.duration < 900 THEN e.duration / 3.0 ELSE 300 END)`, from, to);
    const byShow = all(`SELECT l.show_id AS id, MAX(l.show_title) AS st, SUM(l.seconds) AS secs, COUNT(DISTINCT l.episode_id) AS eps, s.title, s.cats, s.image_url
      FROM listen_log l LEFT JOIN shows s ON s.id = l.show_id WHERE l.day BETWEEN ? AND ? GROUP BY l.show_id ORDER BY secs DESC`, from, to);
    const cat = new Map();
    for (const r of byShow) for (const c of (r.title ? catsOf(r) : [])) cat.set(c, (cat.get(c) || 0) + r.secs);
    const days = all('SELECT day, SUM(seconds) AS secs FROM listen_log WHERE day BETWEEN ? AND ? GROUP BY day ORDER BY day', from, to);
    const months = Array(12).fill(0), weekdays = Array(7).fill(0); // (weekdays: 0 = Monday)
    let streak = 0, cur = 0, prev = null, top = days[0];
    for (const d of days) {
      const dt = new Date(d.day + 'T12:00:00');
      months[dt.getMonth()] += d.secs; weekdays[(dt.getDay() + 6) % 7] += d.secs;
      cur = prev && Math.round((dt - prev) / 864e5) === 1 ? cur + 1 : 1; prev = dt; streak = Math.max(streak, cur);
      if (d.secs > top.secs) top = d;
    }
    const first = get(`SELECT l.episode_id AS id, e.title, COALESCE(s.title, l.show_title) AS show, COALESCE(e.image_url, s.image_url) AS image
      FROM listen_log l LEFT JOIN episodes e ON e.id = l.episode_id LEFT JOIN shows s ON s.id = l.show_id WHERE l.day BETWEEN ? AND ? ORDER BY l.day, l.rowid LIMIT 1`, from, to);
    const topEp = get(`SELECT l.episode_id AS id, e.title, COALESCE(s.title, MAX(l.show_title)) AS show, COALESCE(e.image_url, s.image_url) AS image, SUM(l.seconds) AS secs
      FROM listen_log l LEFT JOIN episodes e ON e.id = l.episode_id LEFT JOIN shows s ON s.id = l.show_id WHERE l.day BETWEEN ? AND ? AND e.id IS NOT NULL
      GROUP BY l.episode_id ORDER BY secs DESC LIMIT 1`, from, to);
    const y0 = new Date(year, 0, 1).getTime(), y1 = new Date(year + 1, 0, 1).getTime();
    const newSubs = get('SELECT COUNT(*) AS n FROM shows WHERE subscribed = 1 AND added_at >= ? AND added_at < ?', y0, y1).n;
    const prevYear = get('SELECT COALESCE(SUM(seconds),0) AS s FROM listen_log WHERE day BETWEEN ? AND ?', (year - 1) + '-01-01', (year - 1) + '-12-31').s;
    return { year, seconds: total.s, days: total.days, episodes: heard.eps, podcasts: heard.pods, streak, newSubs, prevYear,
      topDay: top ? { day: top.day, seconds: top.secs } : null, months, weekdays,
      topShows: byShow.slice(0, 5).map((r) => ({ id: r.id, title: r.title || r.st || '?', image: r.image_url || '', seconds: r.secs, eps: r.eps })),
      topCats: [...cat].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, seconds]) => ({ name, seconds })),
      first: first && first.title ? first : null, topEp: topEp && topEp.title ? topEp : null };
  });

  // Mark all episodes of a show as played
  // (with the setting 'delete after playing' the downloads of these episodes are deleted too, except the ones marked to be kept)
  handle('shows:markAllPlayed', (id) => {
    run('UPDATE episodes SET played=1, position=0 WHERE show_id=?', id);
    all("SELECT id FROM episodes WHERE show_id=? AND dl_state='done'", id).forEach((r) => autoDeleteAfterPlay(r.id));
    dataChanged('eps');
  });

  // Podcast search in the directories (see dirSearch). opts = { country ('all' = all countries), fields }
  handle('search:query', async (term, opts) => {
    const o = opts || {};
    const t = String(term || '').trim().slice(0, 200);
    return t ? visibleResults(await dirSearch(t, o.country === 'all' ? 'all' : validCountry(o.country), o.fields)) : [];
  });
  // Charts (see charts). opts = { country ('all' = all countries), genre (0 = all categories), lang (only with all countries, '' = all) }
  handle('search:top', async (opts) => {
    const o = opts || {};
    const c = o.country === 'all' ? 'all' : validCountry(o.country), lang = /^[a-z]{2}$/.test(o.lang || '') ? o.lang : '';
    return visibleResults(await charts(c, GENRE_IDS.includes(Number(o.genre)) ? Number(o.genre) : 0, lang));
  });
  // Podcasts the user does not want to be suggested any more: block one, count them, reset the list
  handle('discover:block', (feedUrl, title) => { run('INSERT OR REPLACE INTO discover_blocked(feed_url_norm, title, blocked_at) VALUES(?,?,?)', normUrl(feedUrl), String(title || '').slice(0, 300), Date.now()); });
  handle('discover:blockedCount', () => get('SELECT COUNT(*) AS n FROM discover_blocked').n);
  handle('discover:unblockAll', () => { run('DELETE FROM discover_blocked'); });

  // Episode lists: count and (paginated) sections for the UI's virtual list; 'sc' describes the view (see scope() in db.js)
  // Sections of the 'Recommendations' view (see home.js); opts = { q, fields } (search of the view). Built in the query worker thread (see
  // query()); only if that fails, here.
  handle('home:sections', (opts) => query('home', { opts: opts || {} }, () => Home.build(db, opts || {})));
  // Recommendations from outside the subscriptions (see externalRecommendations); loaded separately so that the own sections appear at once
  handle('home:external', () => (settings.recExternal && settings.homeOn ? externalRecommendations() : []));
  // Episode lists (count and sections, see scope() in db.js): with a search text in the worker thread, otherwise here (fast with the indexes)
  handle('eps:count', (sc) => { const s = withSince(sc); return s && s.q ? query('count', { sc: s }, () => DB.count(db, s)) : DB.count(db, s); });
  handle('eps:range', (sc, off, lim) => { const s = withSince(sc); return s && s.q ? query('range', { sc: s, off, lim }, () => DB.range(db, s, off, lim)) : DB.range(db, s, off, lim); });
  // Chapters, transcripts and people of an episode (see extras.js; the people of the episode, otherwise the ones of its show).
  // extras: what exists, without loading anything; chapters/transcript: load (or take from the cache) and read
  handle('eps:extras', (id) => {
    const e = get('SELECT id, show_id, audio_url, mime, is_video, chapters_url, chapters_inline, transcripts FROM episodes WHERE id=?', id); if (!e) return null;
    let tr = []; try { tr = JSON.parse(e.transcripts || '[]'); } catch {}
    let people = all('SELECT DISTINCT name, name_key, role, img, href FROM people WHERE episode_id=? ORDER BY id', id);
    if (!people.length) people = all('SELECT DISTINCT name, name_key, role, img, href FROM people WHERE show_id=? AND episode_id IS NULL ORDER BY id', e.show_id);
    return { chapters: !!(e.chapters_inline || e.chapters_url), maybeChapters: !e.is_video && (/mpeg|mp3/i.test(e.mime || '') || /\.mp3(\?|$)/i.test(e.audio_url || '')), transcript: tr.length > 0, people };
  });
  handle('eps:chapters', (id) => X.chapters(id));
  handle('eps:transcript', (id) => X.transcript(id));
  // People: the ones of a show (whole show), and one person with the shows and the number of episodes in which they appear
  handle('people:show', (id) => all('SELECT name, name_key, role, img, href FROM people WHERE show_id=? AND episode_id IS NULL GROUP BY name_key, role ORDER BY id', id));
  handle('people:get', (key) => {
    const k = String(key || '').trim().toLowerCase();
    const rows = all('SELECT name, role, img, href, show_id, episode_id FROM people WHERE name_key=?', k);
    if (!rows.length) return null;
    const pick = (f) => (rows.find((r) => r[f]) || {})[f] || null;
    const showIds = [...new Set(rows.map((r) => r.show_id))];
    const shows = all(`SELECT id, title, author, image_url, subscribed FROM shows WHERE id IN (${showIds.map(() => '?').join(',')}) ORDER BY subscribed DESC, title COLLATE NOCASE`, ...showIds)
      .map((s) => ({ ...s, host: rows.some((r) => r.show_id === s.id && r.episode_id === null) }));
    return { name: rows[0].name, key: k, img: pick('img'), href: pick('href'), roles: [...new Set(rows.map((r) => r.role))], shows,
      episodes: new Set(rows.filter((r) => r.episode_id).map((r) => r.episode_id)).size };
  });
  // Update notice: current state, check now
  handle('update:state', () => updateInfo);
  handle('update:check', () => checkUpdate());
  // One episode with details of its show
  handle('eps:get', (id) => get(`SELECT e.*, s.title AS show_title, s.image_url AS show_image, s.author AS show_author
    FROM episodes e JOIN shows s ON s.id=e.show_id WHERE e.id=?`, id));
  // Saves the playback position; 'played' marks the episode as finished (position back to 0). Also remembers the duration if the feed did not provide one.
  handle('eps:progress', (id, pos, dur, played) => {
    if (played) run('UPDATE episodes SET played=1, position=0, last_played=? WHERE id=?', Date.now(), id);
    else run('UPDATE episodes SET position=?, duration=CASE WHEN duration=0 AND ?>0 THEN ? ELSE duration END, played=0, last_played=? WHERE id=?', pos, Math.round(dur) || 0, Math.round(dur) || 0, Date.now(), id);
  });
  // Manually mark an episode as played/unplayed
  // (marking an episode as played also deletes its download if the setting 'delete after playing' is on and it is not marked to be kept)
  handle('eps:setPlayed', (id, on) => { run('UPDATE episodes SET played=?, position=0 WHERE id=?', on ? 1 : 0, id); if (on) autoDeleteAfterPlay(id); dataChanged('eps'); });
  // Mark a download to be kept permanently (never deleted automatically) or remove the mark
  handle('eps:setKeep', (id, on) => { run('UPDATE episodes SET dl_keep=? WHERE id=?', on ? 1 : 0, id); dataChanged('eps'); });
  // Save / unsave an episode
  handle('eps:setSaved', (id, on) => { run('UPDATE episodes SET saved=?, saved_at=? WHERE id=?', on ? 1 : 0, on ? Date.now() : null, id); dataChanged('eps'); });

  // Queue ('Up next'): ids, add (front or back), remove, clear and take the next episode.
  // The order is stored in the column 'ord'; inserting at the front = smallest value minus 1.
  // A change made by the user turns the queue into an own list (it is no longer the playlist it was started from, see queue_playlist);
  // removing the episode that starts playing (auto) is no such change.
  const queueOwn = () => run("UPDATE sync_meta SET v=0 WHERE k='queue_playlist'");
  handle('queue:ids', () => all('SELECT episode_id FROM queue ORDER BY ord').map((r) => r.episode_id));
  handle('queue:add', (id, next) => {
    const o = get(`SELECT ${next ? 'COALESCE(MIN(ord),1)-1' : 'COALESCE(MAX(ord),0)+1'} AS o FROM queue`).o;
    run('INSERT OR REPLACE INTO queue(ord, episode_id) VALUES(?,?)', o, id); queueOwn(); dataChanged('queue');
  });
  handle('queue:remove', (id, auto) => { run('DELETE FROM queue WHERE episode_id=?', id); if (!auto) queueOwn(); dataChanged('queue'); });
  handle('queue:clear', () => { run('DELETE FROM queue'); queueOwn(); dataChanged('queue'); });
  // Moves an episode of the queue: to = 'up' | 'down' | 'top' | 'bottom'
  handle('queue:move', (id, to) => { if (moveIn('queue', 'ord', 'episode_id', id, to, null)) { queueOwn(); dataChanged('queue'); } });
  // The playlist the queue was started from (playlists:play), as long as it was not changed - null if the queue is an own list
  handle('queue:source', () => {
    const pid = (get("SELECT v FROM sync_meta WHERE k='queue_playlist'") || {}).v || 0;
    if (!pid || !get('SELECT 1 FROM queue LIMIT 1')) return null;
    const p = get('SELECT id, name FROM playlists WHERE id=?', pid);
    return p || null;
  });
  // Saves the queue as a new playlist (in its order); the queue then counts as started from it
  handle('queue:saveAs', (name) => {
    const ids = all('SELECT episode_id FROM queue ORDER BY ord').map((r) => r.episode_id);
    const id = createPlaylist(name, ids);
    run("UPDATE sync_meta SET v=? WHERE k='queue_playlist'", id); dataChanged('playlists'); dataChanged('queue');
    return id;
  });

  // Playlists (see the tables playlists / playlist_items in db.js)
  handle('playlists:list', () => all(`SELECT p.id, p.name, p.updated_at, COUNT(i.episode_id) AS n, COALESCE(SUM(e.duration), 0) AS secs
      FROM playlists p LEFT JOIN playlist_items i ON i.playlist_id = p.id LEFT JOIN episodes e ON e.id = i.episode_id GROUP BY p.id ORDER BY p.name COLLATE NOCASE`)
    .map((p) => ({ ...p, ...playlistCovers(p.id) })));
  handle('playlists:get', (id) => {
    const p = get(`SELECT p.id, p.name, COUNT(i.episode_id) AS n, COALESCE(SUM(e.duration), 0) AS secs FROM playlists p LEFT JOIN playlist_items i ON i.playlist_id = p.id
      LEFT JOIN episodes e ON e.id = i.episode_id WHERE p.id = ? GROUP BY p.id`, id);
    return p ? { ...p, ...playlistCovers(p.id) } : null;
  });
  handle('playlists:create', (name, ids) => { const id = createPlaylist(name, Array.isArray(ids) ? ids : []); dataChanged('playlists'); return id; });
  handle('playlists:rename', (id, name) => { run('UPDATE playlists SET name=?, updated_at=? WHERE id=?', cleanName(name), Date.now(), id); dataChanged('playlists'); });
  handle('playlists:delete', (id) => { run('DELETE FROM playlists WHERE id=?', id); run("UPDATE sync_meta SET v=0 WHERE k='queue_playlist' AND v=?", id); dataChanged('playlists'); });
  // Adds an episode at the end; returns false if it is in the playlist already
  handle('playlists:add', (id, epId) => {
    if (get('SELECT 1 FROM playlist_items WHERE playlist_id=? AND episode_id=?', id, epId)) return false;
    run('INSERT INTO playlist_items(playlist_id, episode_id, ord) VALUES(?, ?, (SELECT COALESCE(MAX(ord), 0) + 1 FROM playlist_items WHERE playlist_id=?))', id, epId, id);
    run('UPDATE playlists SET updated_at=? WHERE id=?', Date.now(), id); dataChanged('playlists');
    return true;
  });
  handle('playlists:remove', (id, epId) => { run('DELETE FROM playlist_items WHERE playlist_id=? AND episode_id=?', id, epId); run('UPDATE playlists SET updated_at=? WHERE id=?', Date.now(), id); dataChanged('playlists'); });
  handle('playlists:move', (id, epId, to) => { if (moveIn('playlist_items', 'ord', 'episode_id', epId, to, id)) { run('UPDATE playlists SET updated_at=? WHERE id=?', Date.now(), id); dataChanged('playlists'); } });
  // Plays a playlist (fromEp = null) or one of its episodes (fromEp = episode id, started in the view of the playlist): the episode starts
  // (the UI starts it; its id is returned, null if there is none) and the episodes after it in the playlist become 'Up next', in their
  // order. Episodes that were in 'Up next' already move behind them (without the ones of the playlist that were added now), so they play
  // after the playlist. 'Up next' counts as started from the playlist (named in 'Now playing') only if nothing else was in it.
  handle('playlists:play', (id, fromEp) => {
    const ids = all('SELECT episode_id FROM playlist_items WHERE playlist_id=? ORDER BY ord', id).map((r) => r.episode_id);
    const start = fromEp == null ? 0 : ids.indexOf(Number(fromEp));
    if (start < 0 || !ids.length) return null;
    const next = ids.slice(start + 1), taken = new Set([ids[start], ...next]);
    const rest = all('SELECT episode_id FROM queue ORDER BY ord').map((r) => r.episode_id).filter((e) => !taken.has(e));
    DB.tx(db, () => {
      run('DELETE FROM queue');
      [...next, ...rest].forEach((e, i) => run('INSERT INTO queue(ord, episode_id) VALUES(?, ?)', i + 1, e));
      run("UPDATE sync_meta SET v=? WHERE k='queue_playlist'", rest.length || !next.length ? 0 : id);
    });
    dataChanged('queue');
    return ids[start];
  });
  handle('queue:pop', () => {
    const r = get('SELECT ord, episode_id FROM queue ORDER BY ord LIMIT 1');
    if (!r) return null; run('DELETE FROM queue WHERE ord=?', r.ord); dataChanged('queue'); return r.episode_id;
  });

  // Downloads: start, cancel, delete, query running ones, open folder in the file manager, storage usage
  handle('dl:start', (id) => dl.start(id));
  handle('dl:cancel', (id) => dl.cancel(id));
  handle('dl:remove', (id) => dl.remove(id));
  handle('dl:active', () => [...dl.active].map(([id, s]) => ({ id, state: s.state, received: s.received, total: s.total })));
  handle('dl:openFolder', () => shell.openPath(dlDir()));
  // Podcasts that have downloaded or running downloads (choices of the filter in the 'Downloads' view)
  handle('dl:shows', () => all("SELECT DISTINCT s.id, s.title, s.language, s.cats FROM episodes e JOIN shows s ON s.id = e.show_id WHERE e.dl_state IS NOT NULL ORDER BY s.title COLLATE NOCASE"));
  // How many of the downloads (including running ones) are played / unplayed - the played filter is only offered if both exist
  handle('dl:playedCounts', () => get('SELECT COALESCE(SUM(played=1),0) AS played, COALESCE(SUM(played=0),0) AS unplayed FROM episodes WHERE dl_state IS NOT NULL'));
  // The UI reports that an episode was played to the end: with the setting 'delete after playing' its download is removed
  handle('dl:afterPlayed', (id) => autoDeleteAfterPlay(id));
  handle('dl:usage', () => get("SELECT COUNT(*) AS n, COALESCE(SUM(dl_size),0) AS bytes FROM episodes WHERE dl_state='done'"));

  // OPML import, step 1: choose a file and read its feed list. Returns null if the dialog was cancelled,
  // { error: true } if the file is not valid OPML, otherwise { total, unique } (entries in the file / distinct feed addresses).
  handle('opml:pick', async () => {
    const r = await dialog.showOpenDialog(win, { filters: [{ name: 'OPML', extensions: ['opml', 'xml'] }], properties: ['openFile'] });
    if (r.canceled) return null;
    // A session that is still around (e.g. its dialog was closed with Escape) is abandoned so that its analysis stops
    if (importSession) importSession.cancelled = true;
    let list;
    try { list = await parseInWorker(await fs.promises.readFile(r.filePaths[0], 'utf8'), true); } catch { return { error: true }; }
    // The same address (after normalisation) several times in the file is only kept once
    const seen = new Set(), entries = [];
    for (const o of list) { const key = normUrl(o.url); if (!seen.has(key)) { seen.add(key); entries.push(o); } }
    importSession = { total: list.length, entries, fileDups: list.length - entries.length, cancelled: false, items: [], dup: 0, fail: 0, failed: [] };
    return { total: list.length, unique: entries.length };
  });
  // OPML import, step 2: analyse the feeds (see analyzeImport). Returns { total, dup, fail, failed, items } or { cancelled: true }.
  handle('opml:analyze', async () => {
    const s = importSession; if (!s) return null;
    await analyzeImport(s);
    if (s.cancelled) { importSession = null; return { cancelled: true }; }
    return { total: s.total, dup: s.dup, fail: s.fail, failed: s.failed, items: s.items };
  });
  // "Check again" link of the selection dialog: loads the feeds that failed before once more (a single pass per click). Podcasts that work now
  // are added to the session's items, the lists and counters are updated. Returns the same shape as opml:analyze.
  handle('opml:retry', async () => {
    const s = importSession; if (!s) return null;
    const entries = s.failed.map((f) => ({ url: f.url, title: f.title }));
    await analyzeEntries(s, entries, false);
    if (s.cancelled) { importSession = null; return { cancelled: true }; }
    return { total: s.total, dup: s.dup, fail: s.fail, failed: s.failed, items: s.items };
  });
  // Abort the import (while analysing or when the selection dialog is closed)
  handle('opml:cancel', () => { if (importSession) importSession.cancelled = true; importSession = null; });
  // OPML import, step 3: subscribe to the analysed feeds that match the filter (null = all) and - if given - are among the feed addresses
  // 'urls' the user left checked in the list of new podcasts.
  // The feeds are downloaded again here instead of keeping every parsed feed in memory after the analysis (big files would need a lot of memory);
  // loadFeed repeats the duplicate check right before subscribing. Returns the counters for the result message.
  handle('opml:run', async (filter, urls) => {
    const s = importSession; if (!s) return null;
    importSession = null;
    const f = normalizeFilter(filter);
    const picked = Array.isArray(urls) ? new Set(urls.map(String)) : null;
    const chosen = s.items.filter((i) => passesFilter(i.language, i.cats, f) && (!picked || picked.has(i.url)));
    let ok = 0, dup = s.dup, fail = s.fail;
    let done = 0;
    // The UI shows a "still importing" hint with this progress until the new shows are visible in the overview.
    // A feed that fails here (it worked during the analysis) gets one more try before it is counted as failed.
    await Promise.all(chosen.map((i) => feedLimit(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try { const r = await loadFeed(i.url, { subscribe: true }); r.duplicate ? dup++ : ok++; break; } catch { if (attempt) fail++; }
      }
      send('opml:progress', { done: ++done, total: chosen.length, run: true });
    })));
    dataChanged('feeds');
    return { ok, dup, fail, skipped: s.items.length - chosen.length, total: s.total };
  });
  // OPML export: write the subscriptions that match the filter (null = all) to an OPML file.
  // Returns the number of exported podcasts, 0 if nothing matched, null if the save dialog was cancelled.
  handle('opml:export', async (filter) => {
    const rows = exportableShows(filter);
    if (!rows.length) return 0;
    const r = await dialog.showSaveDialog(win, { defaultPath: 'Podiverse-subscriptions.opml', filters: [{ name: 'OPML', extensions: ['opml'] }] });
    if (r.canceled) return null;
    // Escape XML special characters in attribute values
    const esc = (s) => String(s || '').replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
    const lines = rows.map((s) => `    <outline type="rss" text="${esc(s.title)}" title="${esc(s.title)}" xmlUrl="${esc(s.feed_url)}"/>`);
    await fs.promises.writeFile(r.filePath, `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n  <head><title>Podiverse subscriptions</title></head>\n  <body>\n${lines.join('\n')}\n  </body>\n</opml>\n`);
    return rows.length;
  });
  // Set the window title (shows 'Podcast - Episode' during playback)
  // Saves a feed that could not be read (see rememberUnreadable) to a file chosen by the user. Returns 'saved', 'cancelled' or 'none'.
  ipcMain.handle('feed:saveDebug', async (_e, url, title) => {
    const text = unreadable.get(String(url || '').trim());
    if (text === undefined) return 'none';
    const r = await dialog.showSaveDialog(win, { title: String(title || ''), defaultPath: path.join(app.getPath('downloads'), 'podiverse-feed.xml'), filters: [{ name: 'XML', extensions: ['xml'] }] });
    if (r.canceled || !r.filePath) return 'cancelled';
    await fs.promises.writeFile(r.filePath, text, 'utf8');
    return 'saved';
  });
  // Result of a cover resized by the UI (see resizeArt): the JPEG data or null
  ipcMain.handle('art:done', (_e, id, data) => {
    const done = artJobs.get(id);
    if (done) done(data && data.byteLength ? Buffer.from(data) : null);
  });
  // Texts and switches of the macOS menu (see buildMacMenu); only strings are taken over
  // (the texts are kept on every system: the Dock menu and the taskbar buttons use them too)
  ipcMain.handle('menu:labels', (_e, d) => {
    if (!d || typeof d !== 'object') return;
    const labels = {};
    for (const k of Object.keys(MENU_EN)) if (typeof (d.labels || {})[k] === 'string') labels[k] = d.labels[k].slice(0, 100);
    const update = { labels, discoverOn: d.discoverOn !== false, homeOn: d.homeOn !== false, historyOn: d.historyOn !== false, stats: d.stats !== false, review: d.review === true };
    if (MAC_MENU) buildMacMenu(update); else menuState = { ...menuState, ...update, labels: { ...MENU_EN, ...labels } };
    updateControls({});
  });
  // Playback state from the UI: keeps the computer awake while playing (see keepAwake) and updates Dock menu / taskbar buttons.
  // icons (once): PNG data URLs { back, play, pause, fwd } for the taskbar buttons (Windows).
  ipcMain.handle('app:playing', (_e, d) => {
    if (!d || typeof d !== 'object') return;
    playing = !!d.playing; keepAwake();
    if (Number.isInteger(d.id)) currentEp = d.id; // (protected from the download rules)
    const icons = d.icons && typeof d.icons === 'object' ? Object.fromEntries(['back', 'play', 'pause', 'fwd'].filter((k) => /^data:image\/png;base64,/.test(d.icons[k] || '')).map((k) => [k, d.icons[k]])) : null;
    updateControls({ playing, hasEpisode: !!d.hasEpisode, ...(icons && Object.keys(icons).length === 4 ? { icons } : {}) });
  });
  // Long tasks of the UI (see perfLog)
  ipcMain.handle('app:perf', (_e, what, ms) => { if (Number.isFinite(ms) && ms > 0) perfLog('ui', what, ms); });
  // App icon in the color chosen in the settings (drawn by the UI in the shape of the system, see applyAppIcon in app.js); see setAppIcon
  ipcMain.handle('app:icon', (_e, dataUrl, accent) => setAppIcon(dataUrl, accent));
  // Start-up times of the UI (ms since the main process began): written together with the own marks to startup-times.json
  ipcMain.handle('app:startup', (_e, ui) => {
    startUi = Object.fromEntries((Array.isArray(ui) ? ui : []).filter((m) => Array.isArray(m) && typeof m[0] === 'string' && Number.isFinite(m[1])).map(([n, t]) => [n.slice(0, 40), Math.round(t - T0)]));
    writeStartupTimes(); uiIsReady();
  });
  // Brings the window to the front (click on a notification)
  ipcMain.handle('app:show', () => { if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
  ipcMain.handle('title:set', (_e, s) => { if (win && !win.isDestroyed()) win.setTitle(String(s || 'Podiverse').slice(0, 300)); });
  // Read/change settings. After a change the color scheme and download parallelism are applied immediately.
  ipcMain.handle('settings:get', () => publicSettings());
  ipcMain.handle('settings:set', (_e, p) => {
    setSettings(p || {}); applyTheme(); dl.limit.pump();
    if (Object.keys(p || {}).some((k) => /^(dl|autoDelete)/.test(k))) scheduleDlRules();
    return publicSettings();
  });
  // State of the download rules for the settings: used storage, whether the limit is reached, waiting automatic downloads and why
  ipcMain.handle('dl:rules', async () => ({ bytes: (get("SELECT COALESCE(SUM(dl_size),0) AS b FROM episodes WHERE dl_state='done'") || {}).b || 0,
    overLimit: dlOverLimit, pending: pendingIds().size, block: pendingIds().size ? await autoDlBlock() : '', net: await connectionKind() }));
  // Choose the download folder via the system dialog; the folder must be writable
  ipcMain.handle('settings:pickDir', async (_e, title) => {
    const r = await dialog.showOpenDialog(win, { title: String(title || ''), defaultPath: dlDir(), properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return { canceled: true };
    const d = r.filePaths[0];
    try { fs.mkdirSync(d, { recursive: true }); fs.accessSync(d, fs.constants.W_OK); } catch { return { error: true }; }
    setSettings({ downloadDir: d });
    return { settings: publicSettings() };
  });
  // Synchronisation across devices: quick choices, choose a folder (path of a quick choice or via the system dialog), switch off,
  // synchronise now, current state
  ipcMain.handle('sync:candidates', () => syncCandidates());
  // Synchronisation of the settings on/off (device setting)
  ipcMain.handle('sync:settings', (_e, on) => { setSettings({ syncSettings: !!on }); return publicSettings(); });
  ipcMain.handle('sync:choose', async (_e, p, title) => {
    if (typeof p === 'string' && lastCandidates.some((c) => c.path === p)) return syncUse(p);
    const r = await dialog.showOpenDialog(win, { title: String(title || ''), defaultPath: settings.syncDir || (lastCandidates[0] || {}).path || os.homedir(), properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return { canceled: true };
    return syncUse(r.filePaths[0]);
  });
  ipcMain.handle('sync:off', () => { setSettings({ syncDir: '' }); syncConfigure(); return publicSettings(); });
  ipcMain.handle('sync:now', async () => { if (!settings.syncDir) return syncStatus; try { return await updaterCall('syncNow', {}); } catch { return syncStatus; } });
  ipcMain.handle('sync:status', () => syncStatus);
  // gpodder synchronisation: account (save + first round), synchronise now, state
  ipcMain.handle('gp:set', async (_e, p) => ({ status: await gpSet(p || {}), settings: publicSettings() }));
  ipcMain.handle('gp:now', async () => { if (!gpCfg()) return gpStatus; try { return await updaterCall('gpNow', {}); } catch { return gpStatus; } });
  ipcMain.handle('gp:status', () => gpStatus);
  ipcMain.handle('wp:connect', (_e, p) => wpConnect(p || {}));
  ipcMain.handle('wp:repass', (_e, pw) => wpRepass(pw));
  ipcMain.handle('wp:off', () => wpOff());
  ipcMain.handle('wp:now', async () => { if (!wpCfg()) return wpPublic(); try { await updaterCall('wpNow', {}); } catch { /* state below */ } return wpPublic(); });
  ipcMain.handle('wp:status', () => wpPublic());
  // Open links in the default browser - http(s) only, no other schemes
  handle('open:external', (url) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); });
}

// Main window
/* ---------- Window ---------- */
// Creates the main window. Security: contextIsolation + sandbox, no Node in the UI; navigation and new windows
// are blocked (external links open in the browser). The window is shown only once it has been painted.
function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 900, minHeight: 600,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#ffffff', title: 'Podiverse', show: false, autoHideMenuBar: true,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, autoplayPolicy: 'no-user-gesture-required' },
  });
  win.once('ready-to-show', () => win.show());
  // macOS: closing the window only hides it - playback goes on (like Music or Podcasts); the Dock icon or Cmd+Q bring it back / quit
  win.on('close', (e) => { if (process.platform === 'darwin' && !quitting) { e.preventDefault(); win.hide(); } });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.on('closed', () => { win = null; });
}

// Startup: create folders, load settings and database, clean up, register protocols and IPC, open the window
app.whenReady().then(async () => {
  if (!gotLock) return; // second instance: it is quitting, do not touch the database of the first one
  mark('ready');
  dirs = { downloads: path.join(app.getPath('userData'), 'Downloads'), art: path.join(app.getPath('userData'), 'ArtCache') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  loadSettings(); applyTheme();
  if (!settings.deviceId) setSettings({ deviceId: crypto.randomBytes(16).toString('hex') });
  // Open (or create) the database inside the data folder
  db = DB.open(path.join(app.getPath('userData'), 'podiverse.db'));
  mark('database');
  // Downloads that were running when the program ended are not running any more
  run("UPDATE episodes SET dl_state=NULL WHERE dl_state IN ('queued','downloading')");

  // podiverse-media://f/<episode id>: serves the downloaded file of the episode (the path comes from the database, never from the URL)
  protocol.handle('podiverse-media', async (req) => {
    lastAct = 'media file';
    const id = Number(new URL(req.url).pathname.replace(/\D/g, ''));
    const ep = get('SELECT dl_path FROM episodes WHERE id=?', id);
    if (!ep || !ep.dl_path || !fs.existsSync(ep.dl_path)) return new Response(null, { status: 404 });
    return serveFile(ep.dl_path, req, MIME[path.extname(ep.dl_path).toLowerCase()] || 'application/octet-stream');
  });
  // podiverse-art://a/?u=<image URL>: serves the cached cover (loaded and resized on demand; only http/https allowed)
  protocol.handle('podiverse-art', async (req) => {
    lastAct = 'cover';
    const u = new URL(req.url).searchParams.get('u');
    if (!u || !/^https?:\/\//i.test(u)) return new Response(null, { status: 400 });
    const file = path.join(dirs.art, sha1(u) + '.jpg');
    try {
      if (!fs.existsSync(file)) await ensureArt(u, file);
      return await serveFile(file, req, 'image/jpeg', 'public, max-age=31536000, immutable');
    } catch { return new Response(null, { status: 404 }); }
  });

  registerIpc();
  // macOS: own menu bar in the language of the UI (see buildMacMenu); Windows/Linux: no menu
  if (MAC_MENU) { app.setAboutPanelOptions({ applicationName: 'Podiverse', applicationVersion: app.getVersion() }); buildMacMenu({}); }
  else Menu.setApplicationMenu(null);
  createWindow();
  mark('window created');
  win.once('ready-to-show', () => mark('window shown'));
  // The clean-up and the update at startup begin only when the first view is on screen (the UI reports it, see 'app:startup'; at the
  // latest after 15 seconds): at the start the disk and the database belong to the window and the UI.
  afterUi(() => setTimeout(startCleaner, 5000));
  afterUi(() => setTimeout(() => { if (settings.onStart) refreshAll(false, { startup: true }); }, 2000));

  // Development/testing only: PODIVERSE_SHOT=<file.png> saves a screenshot after loading and quits the program
  win.webContents.once('did-finish-load', () => {
    if (process.env.PODIVERSE_SHOT) {
      setTimeout(async () => {
        const img = await win.webContents.capturePage();
        fs.writeFileSync(process.env.PODIVERSE_SHOT, img.toPNG());
        app.quit();
      }, Number(process.env.PODIVERSE_SHOT_DELAY) || 3000);
    }
  });
  // Afterwards a timer checks every minute whether the interval of the automatic update has elapsed
  // Update notice: first check 15 seconds after the start, then every hour whether a day has passed
  setTimeout(updateTick, 15000); setInterval(updateTick, 3600e3);
  // The synchronisation starts together with it (it runs in the update process)
  // (like the update at startup only once the first view is on screen: the first round of the synchronisation reads the files of the other
  // devices and writes their changes into the database - at the start the database belongs to the window and the UI)
  afterUi(() => setTimeout(() => { if (settings.syncDir) syncConfigure(); if (wpCfg()) wpConfigure(); if (gpCfg()) updaterCall('gpConfig', { cfg: gpCfg() }).catch(() => {}); }, 3000));
  setInterval(autoRefreshTick, 60e3);
  // Download rules: 20 seconds after the start and every 10 minutes; waiting automatic downloads are checked every minute
  setTimeout(() => applyDlRules().catch(() => {}), 20000); setInterval(() => applyDlRules().catch(() => {}), 600e3);
  setInterval(pumpPending, 60e3);
});

// Clean-up at the start: runs in its own process (cleaner.js, an Electron utility process), 5 seconds after the first view is on screen,
// so that it delays neither the window nor the UI - deleting leftover partial downloads, old chapter/transcript files and unused preview
// shows. The time it finished is noted in the start times ('cleanup done').
function startCleaner() {
  try {
    const c = utilityProcess.fork(path.join(__dirname, 'cleaner.js'), [], { serviceName: 'Podiverse Cleanup' });
    c.once('message', (m) => {
      mark(m && m.done ? 'cleanup done' : 'cleanup failed'); if (startUi) writeStartupTimes();
      if (m && m.done && m.resnip != null) { setSettings({ snipV: 2 }); if (m.resnip) dataChanged('eps'); }
    });
    c.postMessage({ db: path.join(app.getPath('userData'), 'podiverse.db'), dirs: [dirs.downloads, settings.downloadDir], started: T0, syncOn: !!(settings.syncDir || settings.wpSecret), resnip: settings.snipV < 2 });
  } catch (e) { console.warn('cleanup:', e.message); }
}
// Second program start: restore and focus the existing window
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
// All windows closed: quit on Windows/Linux, keep running on macOS (convention)
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
// macOS: click on the dock icon without a window -> new window
app.on('activate', () => { if (win) win.show(); else if (db) createWindow(); });
// On quit: close the database cleanly (and set it to null first so that no late requests access it)
// With the synchronisation on (folder or WordPress), the own sync file is written first (at most 3 seconds), so that the other devices get the last changes.
let syncFlushed = false;
app.on('before-quit', (e) => {
  quitting = true;
  if ((settings.syncDir || wpCfg()) && updater && !syncFlushed) {
    e.preventDefault(); syncFlushed = true;
    const jobs = [settings.syncDir && updaterCall('syncFlush', {}), wpCfg() && updaterCall('wpFlush', {})].filter(Boolean);
    Promise.race([Promise.allSettled(jobs), new Promise((r) => setTimeout(r, 3000))]).catch(() => {}).finally(() => app.quit());
    return;
  }
  if (updater) updater.kill(); const d = db; db = null; try { d && d.close(); } catch {}
});
