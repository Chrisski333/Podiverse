'use strict';
// Update process: runs as a separate process next to the main process (Electron utility process, started by main.js) and does all the
// work of loading feeds into the library - downloading, reading (parsing) and writing into the database. Like this neither large feeds
// nor many changes at once can make the program stutter: the main process only hands out jobs and passes the results on.
// It has its own connection to the database (SQLite in WAL mode allows that; busy_timeout lets the two processes wait for each other's
// short write transactions instead of failing).
//
// Messages from the main process (process.parentPort):
//   { type: 'init', db, userAgent }                     open the database (first message)
//   { type: 'refresh', id, show, force }                update one show            -> result { newIds, autoDownload }
//   { type: 'refreshAll', id, ids, force }              update several shows, at most 6 at a time -> result { done }
//   { type: 'load', id, url, opts }                     load a feed and store it (opts.subscribe) -> result of loadFeed
//   { type: 'reset', id, show }                         discard manual changes of a show and take the feed values again
//   { type: 'syncConfig', dir, deviceId, deviceName, version }  switch the synchronisation across devices on (dir) or off (see sync.js)
//   { type: 'syncNow', id } / { type: 'syncFlush', id } merge and write now / write the own sync file now
//   { type: 'syncSettings', id, data }                  new values of the synchronised settings (null = not synchronised)
//   { type: 'gpConfig', cfg, reset } / { type: 'gpNow', id }  gpodder synchronisation on/off / synchronise now (see gpodder.js)
//   { type: 'wpConfig', cfg }                           synchronisation through WordPress on (cfg = { base, user, deviceId, deviceName,
//                                                       version, settings, secret }) or off (cfg null) - see wpsync.js
//   { type: 'wpRegister', id, p } -> { code, expires, base, user, secret }  register this device (wpsync.register)
//   { type: 'wpRepass', id, password } -> new key       new password after it was changed in WordPress
//   { type: 'wpLeave', id } / { type: 'wpNow', id } / { type: 'wpFlush', id }  leave / synchronise now / write the own data now
// Answers: { id, result } or { id, error }. Events in between: { event: 'progress', done, total } (refreshAll),
// { event: 'autoDownload', ids } (new episodes of shows with automatic downloads), { event: 'newEpisodes', show, eps } (for the
// notification, see refresh), { event: 'unreadable', url, text } (see loadFeed), { event: 'syncStatus', status } and
// { event: 'syncApplied', eps, played } (values taken over from other devices, see sync.js), { event: 'syncSettings', values, ts }
// (newer settings of another device), { event: 'gpStatus', status } (gpodder synchronisation), { event: 'wpStatus', status }
// (synchronisation through WordPress; the same as syncStatus with kind 'wp', state, interval, base, user).
const DB = require('./db');
const Feeds = require('./feeds');
const { readFeedText } = require('./feedparse');
const Sync = require('./sync');
const Gpodder = require('./gpodder');
const Wp = require('./wpsync');
const { net } = require('electron');

let db = null, F = null, sync = null, gp = null, wsync = null;
const fetch = (url, opts) => net.fetch(url, opts);
// gpodder synchronisation: a round every 15 minutes, and 2 minutes after a change here (sync_meta 'dirty'), at the earliest
const GP_EVERY = 15 * 60e3, GP_AFTER_CHANGE = 2 * 60e3;
let gpLast = 0, gpLastDirty = 0, gpTimer = null;
function gpTick() {
  if (!gp || !gp.status().on) return;
  const dirty = (db.prepare("SELECT v FROM sync_meta WHERE k='dirty'").get() || {}).v || 0, now = Date.now();
  if (now - gpLast >= GP_EVERY || (dirty > gpLastDirty && now - gpLast >= GP_AFTER_CHANGE)) { gpLast = now; gpLastDirty = dirty; gp.run(); }
}
const post = (m) => process.parentPort.postMessage(m);

// Runs async tasks with at most max at the same time (like limiter() in main.js)
function limiter(max) {
  let active = 0; const q = [];
  const next = () => { while (active < max && q.length) { active++; const { fn, res, rej } = q.shift(); fn().then(res, rej).finally(() => { active--; next(); }); } };
  return (fn) => new Promise((res, rej) => { q.push({ fn, res, rej }); next(); });
}
const feedLimit = limiter(6);

// Updates one show and reports to the main process: new episodes of shows with automatic downloads ('autoDownload') and new episodes
// for the notification ('newEpisodes': only subscribed shows with notifications on, and only episodes published in the last 7 days -
// so that a podcast that republishes its archive or moves to a new address does not flood the notifications)
async function refresh(id, force) {
  const r = await F.refreshShow(id, force);
  const ids = r.newIds || [];
  if (r.autoDownload && ids.length) post({ event: 'autoDownload', ids: ids.slice(0, 3) });
  if (ids.length) {
    const show = db.prepare('SELECT id, title, subscribed, notify FROM shows WHERE id=?').get(id);
    if (show && show.subscribed && show.notify) {
      const eps = db.prepare(`SELECT id, title FROM episodes WHERE id IN (${ids.map(() => '?').join(',')}) AND pub_date >= ? ORDER BY pub_date DESC`)
        .all(...ids, Date.now() - 7 * 864e5);
      if (eps.length) post({ event: 'newEpisodes', show: { id: show.id, title: show.title }, eps });
    }
  }
  return { newIds: ids, autoDownload: !!r.autoDownload };
}

const jobs = {
  init({ db: file, userAgent }) {
    db = DB.open(file);
    db.exec('PRAGMA busy_timeout=5000');
    F = Feeds.create({ db: () => db, userAgent, readFeed: async (text, prev) => readFeedText(text, prev), onUnreadable: (url, text) => post({ event: 'unreadable', url, text }) });
    sync = Sync.create({ db: () => db, F, post });
    gp = Gpodder.create({ db: () => db, F, post, fetch });
    // (the second instance of sync.js: the same merging, the data on the WordPress website)
    wsync = Sync.create({ db: () => db, F, post, event: 'wpStatus' });
  },
  refresh: ({ show, force }) => refresh(show, force),
  async refreshAll({ ids, force }) {
    let done = 0;
    post({ event: 'progress', done, total: ids.length });
    await Promise.all(ids.map((id) => feedLimit(async () => {
      try { await refresh(id, force); } catch { /* individual feeds are allowed to fail (the failure is recorded in the database) */ }
      post({ event: 'progress', done: ++done, total: ids.length });
    })));
    sync.afterRefresh(); wsync.afterRefresh(); // new episodes may make values of other devices applicable
    if (gp.status().on) { gpLast = Date.now(); gp.run(); } // (actions for episodes that were not known yet)
    return { done };
  },
  load: ({ url, opts }) => F.loadFeed(url, opts || {}),
  syncConfig: (m) => sync.configure(m.dir ? { dir: m.dir, deviceId: m.deviceId, deviceName: m.deviceName, version: m.version, settings: m.settings || null } : null),
  syncSettings: (m) => { sync.setSettings(m.data); wsync.setSettings(m.data); },
  wpConfig: ({ cfg: c }) => wsync.configure(c ? { store: Wp.store(fetch, c), deviceId: c.deviceId, deviceName: c.deviceName, version: c.version,
    settings: c.settings || null, info: { base: c.base, user: c.user } } : null),
  wpRegister: ({ p }) => Wp.register(fetch, p),
  async wpRepass({ password }) {
    const st = wsync.store(); if (!st || st.kind !== 'wp') throw new Error('off');
    const enc = await st.repass(password);
    wsync.now();
    return enc;
  },
  async wpLeave() { const st = wsync.store(); wsync.configure(null); if (st && st.kind === 'wp') await st.leave(); return true; },
  wpNow: () => wsync.now(),
  wpFlush: () => wsync.flush(),
  gpConfig(m) {
    gp.configure(m.cfg || null, !!m.reset);
    clearInterval(gpTimer); gpTimer = null;
    // first round 20 seconds after switching on (or after the start), then checked every minute
    if (gp.status().on) { gpLast = Date.now() - GP_EVERY + 20e3; gpTimer = setInterval(gpTick, 60e3); setTimeout(gpTick, 21e3); }
  },
  gpNow: () => { gpLast = Date.now(); return gp.run(); },
  syncNow: () => sync.now(),
  syncFlush: () => sync.flush(),
  async reset({ show }) {
    const s = db.prepare('SELECT feed_url FROM shows WHERE id=?').get(show); if (!s) return false;
    const meta = await F.fetchFeed(s.feed_url);
    const parsed = readFeedText(meta.text, null);
    db.prepare('UPDATE shows SET user_edits=NULL WHERE id=?').run(show);
    F.applyFeed(s.feed_url, parsed, meta);
    return true;
  },
};

process.parentPort.on('message', async ({ data: m }) => {
  try {
    const result = await jobs[m.type](m);
    if (m.id) post({ id: m.id, result });
  } catch (e) {
    if (m.id) post({ id: m.id, error: e instanceof Wp.WpError ? e.code : String((e && e.message) || e) });
  }
});
