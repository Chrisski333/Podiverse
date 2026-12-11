'use strict';
// Synchronisation across devices through a folder that a sync service (iCloud Drive, OneDrive, Dropbox, Google Drive, Nextcloud,
// Syncthing, ...) keeps the same on all devices - no own server needed - or through a WordPress website with the plugin 'CastSpace Sync'
// (see wpsync.js: the same files, end-to-end encrypted). Runs in the update process (updater.js); the two ways can run side by side,
// each with its own instance of this module. Only the storage differs ('store': folderStore below or the store of wpsync.js):
//   write(gz) the own file · list() the files of the other devices with a key that changes with their content · read(name) one of them ·
//   timing() the rounds · state 'active' or (WordPress) 'pending' / 'password' / 'removed' / 'forbidden' · check() asks for the state
//
// How it works:
//   - Every device writes only its own file '<device id>.json.gz' into the folder and reads the files of the other devices. As no two
//     devices ever write the same file, the sync services never produce conflict copies. The database itself is never put into the
//     folder (a database file copied by a sync service while it is written would be damaged).
//   - Synchronised: subscriptions, 'download automatically' and 'notify' per podcast, playback position (with the time of the last
//     playback), played, saved, the queue 'Up next' and the playlists; optionally (if switched on in the settings) the settings of the program that do not
//     belong to a device (see SYNCED_SETTINGS in main.js). Not synchronised: downloads, covers, folders and other device settings.
//   - Every value has the time stamp of its last change (columns *_ts, set by the triggers in db.js). Merging takes the newer value per
//     field ('last change wins'); a value taken over keeps the time stamp of the device it came from, so it is not sent back as a change.
//     The queue is synchronised as a whole (the newest queue wins). Playlists are recognised by their uid; per playlist the newest version
//     wins as a whole (name and episodes, time = updated_at); a deleted playlist (playlist_gone) is deleted on the other devices unless it
//     was changed there after the deletion.
//   - Podcasts and episodes are recognised by the feed address (normalised, see normUrl) and the guid of the episode; podcasts that are
//     subscribed on another device are subscribed here (the feed is loaded), episodes that are not known here yet are fetched by
//     updating their podcast (at most once an hour per podcast).
//   - The own file is written 10 seconds after a change (while playing at most every 2 minutes) and only if its content changed; the
//     files of the other devices are read when the folder reports a change and at least every minute (only files whose size or time
//     changed are read again). Files are written to a temporary file first and then renamed, so the other devices never read half a file.
//   - iCloud on macOS may keep files of other devices only in the cloud (shown as '.<name>.icloud'); they are requested with 'brctl download'.
//
// File format (JSON, gzip): { format: 1, app, version, device: { id, name, platform }, written,
//   shows: [[feed_url, title, author, subscribed, sub_ts, auto_download, auto_ts, notify, notify_ts]],
//   eps:   [[show index, guid, position, pos_ts, last_played, played, played_ts, saved, saved_at, saved_ts]],
//   queue: { ts, items: [[show index, guid]] },
//   playlists: [[uid, name, ts, [[show index, guid]]]], plGone: [[uid, ts]],
//   settings: { values: { key: value }, ts: { key: ms } } (only if the device synchronises its settings) }
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFile } = require('child_process');
const DB = require('./db');

const FORMAT = 1;
const FILE_RE = /^([0-9a-f]{32})\.json\.gz$/;
const ICLOUD_RE = /^\.([0-9a-f]{32}\.json\.gz)\.icloud$/;
const EXPORT_DELAY = 10e3, EXPORT_MAX_WAIT = 120e3, IMPORT_POLL = 60e3, TICK = 5e3;
// A podcast is updated for the sync (to find episodes that are not known here yet) at most once an hour; a feed that could not be loaded
// for subscribing is tried again after an hour
const REFRESH_GAP = 3600e3, LOAD_RETRY = 3600e3;

// ctx = { db: () => database, F: feed functions (feeds.js), post(message) to the main process }
function create(ctx) {
  const { F, post } = ctx;
  const db = () => ctx.db();
  let cfg = null; // { dir or store, deviceId, deviceName, version, settings, info }
  let store = null; // storage of the files (see the top of this file)
  let stateAt = 0; // time the state of a store that is not active was last asked for
  let settingsChanged = false; // the synchronised settings changed since the own file was written
  let timer = null, watcher = null, watchTimer = null;
  let chain = Promise.resolve();
  let lastHash = null, lastExportDirty = -1, lastExportAt = 0, lastImportPoll = 0, forceApply = false;
  const files = new Map(); // file name -> { key: 'mtime:size', doc } of the other devices
  const refreshedAt = new Map(); // show id -> time it was updated for the sync
  const loadFailed = new Map(); // feed url -> time loading it failed
  // Normalised feed address of another device -> local show id, for podcasts that exist here under another address (the feed moved,
  // or loading it found the same podcast already subscribed under another address)
  const aliases = new Map();
  let status = { on: false };

  const meta = (k) => { const r = db().prepare('SELECT v FROM sync_meta WHERE k=?').get(k); return r ? r.v : 0; };
  const event = ctx.event || 'syncStatus';
  const setStatus = (p) => { status = { ...status, ...p }; post({ event, status }); };
  // Runs the sync steps one after another (never two at the same time)
  // (an error of a WordPress store may also change its state, e.g. 'removed' - it is passed on with the error)
  const run = (fn) => (chain = chain.then(fn).catch((e) => setStatus({ error: (e && e.code) || String((e && e.message) || e), ...(store ? { state: store.state } : {}) })));

  /* ---------- Writing the own file ---------- */
  function snapshot() {
    const d = db();
    const shows = d.prepare(`SELECT id, feed_url, title, author, subscribed, sub_ts, auto_download, auto_ts, notify, notify_ts FROM shows
      WHERE sub_ts > 0 OR auto_ts > 0 OR notify_ts > 0
        OR id IN (SELECT show_id FROM episodes WHERE pos_ts > 0 OR played_ts > 0 OR saved_ts > 0)
        OR id IN (SELECT e.show_id FROM queue q JOIN episodes e ON e.id = q.episode_id)
        OR id IN (SELECT e.show_id FROM playlist_items i JOIN episodes e ON e.id = i.episode_id) ORDER BY id`).all();
    const idx = new Map(shows.map((s, i) => [s.id, i]));
    const eps = d.prepare('SELECT show_id, guid, position, pos_ts, last_played, played, played_ts, saved, saved_at, saved_ts FROM episodes WHERE pos_ts > 0 OR played_ts > 0 OR saved_ts > 0').all()
      .map((e) => [idx.get(e.show_id), e.guid, Math.round(e.position), e.pos_ts, e.last_played || 0, e.played, e.played_ts, e.saved, e.saved_at || 0, e.saved_ts]);
    const items = d.prepare('SELECT e.show_id, e.guid FROM queue q JOIN episodes e ON e.id = q.episode_id ORDER BY q.ord').all().map((r) => [idx.get(r.show_id), r.guid]);
    const plItems = d.prepare('SELECT e.show_id, e.guid FROM playlist_items i JOIN episodes e ON e.id = i.episode_id WHERE i.playlist_id=? ORDER BY i.ord');
    const playlists = d.prepare('SELECT id, uid, name, updated_at FROM playlists WHERE uid IS NOT NULL ORDER BY id').all()
      .map((p) => [p.uid, p.name, p.updated_at, plItems.all(p.id).map((r) => [idx.get(r.show_id), r.guid])]);
    const plGone = d.prepare('SELECT uid, ts FROM playlist_gone').all().map((g) => [g.uid, g.ts]);
    return {
      shows: shows.map((s) => [s.feed_url, s.title || '', s.author || '', s.subscribed, s.sub_ts, s.auto_download, s.auto_ts, s.notify, s.notify_ts]),
      eps, queue: { ts: meta('queue_ts'), items }, playlists, plGone,
      ...(cfg.settings ? { settings: cfg.settings } : {}),
    };
  }
  async function exportNow() {
    if (!cfg) return;
    const dirty = meta('dirty');
    const data = snapshot();
    const body = JSON.stringify(data);
    const hash = crypto.createHash('sha1').update(body).digest('hex');
    lastExportDirty = dirty; lastExportAt = Date.now(); settingsChanged = false;
    if (hash === lastHash && store.exists()) return;
    const doc = { format: FORMAT, app: 'CastSpace', version: cfg.version, device: { id: cfg.deviceId, name: cfg.deviceName, platform: process.platform }, written: Date.now(), ...data };
    await store.write(zlib.gzipSync(JSON.stringify(doc)));
    lastHash = hash;
    setStatus({ at: Date.now(), error: null });
  }

  /* ---------- Reading the files of the other devices ---------- */
  async function readOthers() {
    let changed = false;
    const present = new Set();
    for (const { name: n, key } of await store.list()) {
      present.add(n);
      const old = files.get(n);
      if (old && old.key === key) continue;
      try {
        const doc = JSON.parse(zlib.gunzipSync(await store.read(n)));
        if (doc && doc.format === FORMAT && Array.isArray(doc.shows) && Array.isArray(doc.eps)) { files.set(n, { key, doc }); changed = true; }
      } catch (e) {
        // still being written or downloaded by the sync service: read again next time. (WordPress: data that cannot be decrypted - another
        // password - is skipped; the device sends it again once it knows the new password.)
        if (e && ['unknown_device', 'password', 'forbidden', 'pending'].includes(e.code)) throw e;
      }
    }
    for (const n of [...files.keys()]) if (!present.has(n)) { files.delete(n); }
    const devices = [...files.values()].map(({ doc }) => ({ name: String((doc.device && doc.device.name) || '?').slice(0, 100), platform: doc.device && doc.device.platform, written: doc.written || 0, version: doc.version || '' }))
      .sort((a, b) => b.written - a.written);
    setStatus({ devices });
    return changed;
  }

  /* ---------- Merging ---------- */
  // Local show of a feed address (normalised), from a map built once per merge
  function showMap() {
    const m = new Map();
    for (const s of db().prepare('SELECT id, feed_url, subscribed FROM shows').all()) {
      const k = F.normUrl(s.feed_url), o = m.get(k);
      if (!o || (s.subscribed && !o.subscribed)) m.set(k, s);
    }
    for (const [k, id] of aliases) if (!m.has(k)) m.set(k, { id });
    return m;
  }
  // Loads the podcasts that another device subscribed (newer than here) or that hold saved episodes / queue entries, but do not exist here
  async function loadMissing(docs) {
    const local = showMap();
    const want = new Map(); // normalised url -> { url, subscribe }
    for (const doc of docs) {
      const needed = new Set();
      for (const e of doc.eps) if (e[7] === 1) needed.add(e[0]);
      for (const it of (doc.queue && doc.queue.items) || []) needed.add(it[0]);
      for (const pl of Array.isArray(doc.playlists) ? doc.playlists : []) for (const it of Array.isArray(pl[3]) ? pl[3] : []) needed.add(it[0]);
      doc.shows.forEach((s, i) => {
        const k = F.normUrl(s[0]);
        if (local.has(k)) return;
        const sub = s[3] === 1 && s[4] > 0;
        if (!sub && !needed.has(i)) return;
        const w = want.get(k) || { url: s[0], subscribe: false, ts: 0 };
        // the newest decision about the subscription counts
        if (s[4] >= w.ts) { w.subscribe = s[3] === 1; w.ts = s[4]; }
        want.set(k, w);
      });
    }
    let loaded = 0;
    for (const w of want.values()) {
      if (!/^https?:\/\//i.test(w.url) || Date.now() - (loadFailed.get(w.url) || 0) < LOAD_RETRY) continue;
      try {
        const res = await F.loadFeed(w.url, { subscribe: w.subscribe });
        if (res && res.showId) aliases.set(F.normUrl(w.url), res.showId);
        loaded++;
      } catch { loadFailed.set(w.url, Date.now()); }
    }
    return loaded;
  }
  // Takes over the newer values of all files. Returns { eps: changed episode ids, played: episodes that became played, missing: shows
  // with unknown episodes, changed: whether anything changed }
  // So that the main process never waits long for the database (its writes wait while another process writes - and while it waits, the
  // whole program stands still), the comparison of the episodes happens before any write (reading never blocks the other processes), and
  // only the changes are written, in small transactions with a short pause in between. Each update only applies if the value here is still
  // older (the time stamp is part of the condition), so a change made here in the meantime is never overwritten. The podcasts, the queue
  // and the playlists follow in one short transaction at the end.
  async function merge(docs) {
    const d = db();
    const local = showMap();
    const r = { eps: new Set(), played: [], missing: new Set(), changed: false };
    const getShow = d.prepare('SELECT id, subscribed, sub_ts, auto_download, auto_ts, notify, notify_ts FROM shows WHERE id=?');
    const getEp = d.prepare('SELECT id, position, pos_ts, played, played_ts, saved, saved_ts FROM episodes WHERE show_id=? AND guid=?');
    const setSub = d.prepare('UPDATE shows SET subscribed=?, sub_ts=?, added_at=CASE WHEN ?=1 AND subscribed=0 THEN ? ELSE added_at END WHERE id=?');
    const setAuto = d.prepare('UPDATE shows SET auto_download=?, auto_ts=? WHERE id=?');
    const setNotify = d.prepare('UPDATE shows SET notify=?, notify_ts=? WHERE id=?');
    const setPos = d.prepare('UPDATE episodes SET position=?, pos_ts=?, last_played=MAX(COALESCE(last_played, 0), ?) WHERE id=? AND pos_ts < ?');
    // (with the time of the last listening of the other device, if it has one - an episode heard to the end there appears in 'History' here)
    const setPlayed = d.prepare('UPDATE episodes SET played=?, played_ts=?, last_played=CASE WHEN ? > 0 THEN MAX(COALESCE(last_played, 0), ?) ELSE last_played END WHERE id=? AND played_ts < ?');
    const setSaved = d.prepare('UPDATE episodes SET saved=?, saved_at=?, saved_ts=? WHERE id=? AND saved_ts < ?');
    // 1. read: local ids of the podcasts of every file and the episode values that are newer than here
    const docIds = docs.map((doc) => doc.shows.map((s) => { const l = local.get(F.normUrl(s[0])); return l ? l.id : null; }));
    const ops = []; // [statement, parameters, episode id, became played]
    docs.forEach((doc, di) => {
      const ids = docIds[di];
      for (const e of doc.eps) {
        const sid = ids[e[0]]; if (!sid) continue;
        const l = getEp.get(sid, String(e[1]));
        if (!l) { if (Math.max(e[3], e[6], e[9]) > 0) r.missing.add(sid); continue; }
        if (e[3] > l.pos_ts) ops.push([setPos, [Math.max(0, Number(e[2]) || 0), e[3], e[4] || 0, l.id, e[3]], l.id, false]);
        if (e[6] > l.played_ts) ops.push([setPlayed, [e[5] ? 1 : 0, e[6], e[4] || 0, e[4] || 0, l.id, e[6]], l.id, !!e[5] && !l.played]);
        if (e[9] > l.saved_ts) ops.push([setSaved, [e[7] ? 1 : 0, e[7] ? (e[8] || Date.now()) : null, e[9], l.id, e[9]], l.id, false]);
      }
    });
    // 2. write the episode changes in portions
    for (let i = 0; i < ops.length; i += 300) {
      DB.tx(d, () => {
        for (const [st, a, id, played] of ops.slice(i, i + 300)) {
          if (Number(st.run(...a).changes)) { r.eps.add(id); if (played && !r.played.includes(id)) r.played.push(id); }
        }
      });
      if (i + 300 < ops.length) await new Promise((res) => setTimeout(res, 15));
    }
    // 3. podcasts, queue and playlists
    let queue = null; // newest queue of the other devices
    DB.tx(d, () => {
      docs.forEach((doc, di) => {
        const ids = docIds[di];
        doc.shows.forEach((s, i) => {
          if (!ids[i]) return;
          const l = getShow.get(ids[i]);
          if (!l) { ids[i] = null; return; } // (deleted in the meantime)
          if (s[4] > l.sub_ts) { setSub.run(s[3] ? 1 : 0, s[4], s[3] ? 1 : 0, Date.now(), l.id); r.changed = true; }
          if (s[6] > l.auto_ts) { setAuto.run(s[5] ? 1 : 0, s[6], l.id); r.changed = true; }
          if (s[8] > l.notify_ts) { setNotify.run(s[7] ? 1 : 0, s[8], l.id); r.changed = true; }
        });
        const q = doc.queue;
        if (q && q.ts > 0 && (!queue || q.ts > queue.ts)) queue = { ts: q.ts, items: q.items || [], ids };
      });
      // The queue as a whole, if the newest one of the other devices is newer than the one here
      if (queue && queue.ts > meta('queue_ts')) {
        const want = [];
        for (const [si, guid] of queue.items) {
          const sid = queue.ids[si]; if (!sid) continue;
          const l = getEp.get(sid, String(guid));
          if (l) { if (!want.includes(l.id)) want.push(l.id); } else r.missing.add(sid);
        }
        d.prepare('DELETE FROM queue').run();
        const ins = d.prepare('INSERT INTO queue(ord, episode_id) VALUES(?, ?)');
        want.forEach((id, i) => ins.run(i + 1, id));
        // (the triggers set the time stamp to now - the queue keeps the one of the device it came from)
        d.prepare("UPDATE sync_meta SET v=? WHERE k='queue_ts'").run(queue.ts);
        d.prepare("UPDATE sync_meta SET v=0 WHERE k='queue_playlist'").run(); // (the queue of another device is no playlist of this one)
        r.changed = true;
      }
      if (mergePlaylists(docs, getEp, r)) r.changed = true;
    });
    if (r.eps.size) r.changed = true;
    return r;
  }
  // Playlists of the other devices (inside the transaction of merge). The newest version of a playlist (uid) wins as a whole; episodes
  // that are not known here yet are left out for now - the playlist then keeps a time stamp 1 ms older, so that it is taken over again
  // (complete) after their podcast was updated. Returns whether anything changed.
  function mergePlaylists(docs, getEp, r) {
    const d = db();
    const remote = new Map(), goneR = new Map(), shows = showMap();
    for (const doc of docs) {
      const ids = doc.shows.map((s) => { const l = shows.get(F.normUrl(s[0])); return l ? l.id : null; });
      for (const g of Array.isArray(doc.plGone) ? doc.plGone : []) if (typeof g[0] === 'string' && g[1] > (goneR.get(g[0]) || 0)) goneR.set(g[0], g[1]);
      for (const pl of Array.isArray(doc.playlists) ? doc.playlists : []) {
        const [uid, name, ts, items] = pl;
        if (typeof uid !== 'string' || !/^[0-9a-f]{8,64}$/.test(uid) || !(ts > 0)) continue;
        const o = remote.get(uid);
        if (!o || ts > o.ts) remote.set(uid, { name: String(name || 'Playlist').slice(0, 200), ts, items: Array.isArray(items) ? items : [], ids });
      }
    }
    if (!remote.size && !goneR.size) return false;
    const local = new Map(d.prepare('SELECT id, uid, name, updated_at FROM playlists WHERE uid IS NOT NULL').all().map((p) => [p.uid, p]));
    const goneL = new Map(d.prepare('SELECT uid, ts FROM playlist_gone').all().map((g) => [g.uid, g.ts]));
    let changed = false;
    for (const [uid, ts] of goneR) {
      const l = local.get(uid);
      if (l && l.updated_at <= ts) {
        d.prepare('DELETE FROM playlists WHERE id=?').run(l.id);
        d.prepare("UPDATE sync_meta SET v=0 WHERE k='queue_playlist' AND v=?").run(l.id);
        local.delete(uid); changed = true;
      }
      if (!l || l.updated_at <= ts) d.prepare('INSERT OR REPLACE INTO playlist_gone(uid, ts) VALUES(?, ?)').run(uid, Math.max(ts, goneL.get(uid) || 0));
    }
    const items = d.prepare('SELECT episode_id FROM playlist_items WHERE playlist_id=? ORDER BY ord');
    for (const [uid, p] of remote) {
      if ((goneR.get(uid) || 0) >= p.ts || (goneL.get(uid) || 0) >= p.ts) continue;
      const l = local.get(uid);
      if (l && l.updated_at >= p.ts) continue;
      const want = []; let complete = true;
      for (const [si, guid] of p.items) {
        const sid = p.ids[si]; if (!sid) { complete = false; continue; }
        const e = getEp.get(sid, String(guid));
        if (e) { if (!want.includes(e.id)) want.push(e.id); } else { complete = false; r.missing.add(sid); }
      }
      const ts = complete ? p.ts : p.ts - 1;
      if (l && l.name === p.name && JSON.stringify(items.all(l.id).map((x) => x.episode_id)) === JSON.stringify(want)) {
        if (l.updated_at !== ts) d.prepare('UPDATE playlists SET updated_at=? WHERE id=?').run(ts, l.id);
        continue;
      }
      let id = l && l.id;
      if (id) d.prepare('UPDATE playlists SET name=?, updated_at=? WHERE id=?').run(p.name, ts, id);
      else id = Number(d.prepare('INSERT INTO playlists(name, created_at, updated_at, uid) VALUES(?, ?, ?, ?)').run(p.name, p.ts, ts, uid).lastInsertRowid);
      d.prepare('DELETE FROM playlist_items WHERE playlist_id=?').run(id);
      const ins = d.prepare('INSERT INTO playlist_items(playlist_id, episode_id, ord) VALUES(?, ?, ?)');
      want.forEach((e, i) => ins.run(id, e, i + 1));
      changed = true;
    }
    return changed;
  }
  async function importNow() {
    if (!cfg) return;
    lastImportPoll = Date.now();
    const changed = await readOthers();
    if (!changed && !forceApply) { setStatus({ at: Date.now(), error: null }); return; }
    forceApply = false;
    const docs = [...files.values()].map((f) => f.doc);
    const loaded = await loadMissing(docs);
    const r = await merge(docs);
    // Episodes that another device knows but this one not yet: update their podcasts once and merge again
    const toRefresh = [...r.missing].filter((id) => Date.now() - (refreshedAt.get(id) || 0) >= REFRESH_GAP);
    if (toRefresh.length) {
      for (const id of toRefresh) { refreshedAt.set(id, Date.now()); try { await F.refreshShow(id, false); } catch { /* unreachable feed */ } }
      const r2 = await merge(docs);
      r2.eps.forEach((id) => r.eps.add(id)); r.played.push(...r2.played); r.changed = r.changed || r2.changed;
    }
    if (r.changed || loaded) post({ event: 'syncApplied', eps: [...r.eps], played: r.played });
    mergeSettings(docs);
    setStatus({ at: Date.now(), error: null });
  }

  // Settings: per setting the newest value of all devices that synchronise their settings; the ones newer than here go to the main process
  // (which takes them over with their time stamps and passes them back - see setSettings in main.js)
  function mergeSettings(docs) {
    const mine = cfg.settings; if (!mine) return;
    const values = {}, ts = {};
    for (const doc of docs) {
      const st = doc.settings; if (!st || !st.values || !st.ts) continue;
      for (const k of Object.keys(mine.values)) {
        const t = Number(st.ts[k]) || 0;
        if (k in st.values && t > (mine.ts[k] || 0) && t > (ts[k] || 0)) { values[k] = st.values[k]; ts[k] = t; }
      }
    }
    if (!Object.keys(values).length) return;
    // (noted here at once, so that the next round does not report them again before the main process passed them back)
    cfg.settings = { values: { ...mine.values, ...values }, ts: { ...mine.ts, ...ts } };
    post({ event: 'syncSettings', values, ts });
  }

  /* ---------- Storage in a folder ---------- */
  // Files '<device id>.json.gz' in the folder; the key of a file is its time and size
  function folderStore(dir, deviceId) {
    const own = deviceId + '.json.gz', file = path.join(dir, own);
    return {
      kind: 'folder', state: 'active',
      exists: () => fs.existsSync(file),
      async write(gz) {
        await fsp.mkdir(dir, { recursive: true });
        const tmp = path.join(dir, '.' + deviceId + '.tmp');
        await fsp.writeFile(tmp, gz);
        // (on Windows a sync service may hold the old file for a moment - then it is overwritten directly)
        try { await fsp.rename(tmp, file); } catch { await fsp.writeFile(file, gz); await fsp.rm(tmp, { force: true }); }
      },
      async list() {
        const names = await fsp.readdir(dir);
        // iCloud (macOS): files that are only in the cloud are requested; they are read on one of the next rounds
        if (process.platform === 'darwin') {
          for (const n of names) { const m = ICLOUD_RE.exec(n); if (m && m[1] !== own) execFile('brctl', ['download', path.join(dir, m[1])], () => {}); }
        }
        const out = [];
        for (const n of names) {
          if (!FILE_RE.test(n) || n === own) continue;
          try { const st = await fsp.stat(path.join(dir, n)); out.push({ name: n, key: st.mtimeMs + ':' + st.size }); } catch { /* gone */ }
        }
        return out;
      },
      read: (n) => fsp.readFile(path.join(dir, n)),
      timing: () => ({ exportDelay: EXPORT_DELAY, maxWait: EXPORT_MAX_WAIT, poll: IMPORT_POLL, minGap: 0 }),
    };
  }

  /* ---------- Control ---------- */
  async function tick() {
    if (!cfg) return;
    const now = Date.now();
    // A store that is not active (WordPress: waiting for the registration code, new password, removed) is only asked for its state - while
    // waiting for the code every 5 seconds, otherwise every minute; once it is active, the synchronisation begins
    if (store.state !== 'active') {
      if (now - stateAt < (store.state === 'pending' || store.state === 'unknown' ? 5e3 : 60e3)) return;
      stateAt = now;
      await run(async () => { await store.check(); setStatus({ state: store.state, interval: store.interval, expires: store.expires || 0, error: null }); });
      if (store.state === 'active') { lastImportPoll = 0; lastHash = null; forceApply = true; await run(async () => { await importNow(); await exportNow(); }); }
      return;
    }
    const T = store.timing(), dirty = meta('dirty');
    if ((settingsChanged || (dirty > lastExportDirty && (now - dirty >= T.exportDelay || now - lastExportAt >= T.maxWait))) && now - lastExportAt >= T.minGap) await run(exportNow);
    if (now - lastImportPoll >= T.poll) await run(importNow);
  }
  function stop() {
    clearInterval(timer); timer = null; clearTimeout(watchTimer);
    if (watcher) { try { watcher.close(); } catch {} watcher = null; }
  }
  // Switches the synchronisation on (c = { dir or store, deviceId, deviceName, version, settings, info }) or off (null / c.dir empty)
  function configure(c) {
    stop();
    cfg = c && (c.dir || c.store) ? c : null;
    files.clear(); lastHash = null; lastExportDirty = -1; lastImportPoll = 0; stateAt = 0;
    if (!cfg) { store = null; status = { on: false }; post({ event, status }); return; }
    store = cfg.store || folderStore(cfg.dir, cfg.deviceId);
    status = { on: true, kind: store.kind, dir: cfg.dir || '', ...(cfg.info || {}), state: store.state, at: 0, error: null, devices: [] };
    if (store.kind === 'folder') {
      try {
        fs.mkdirSync(cfg.dir, { recursive: true });
        watcher = fs.watch(cfg.dir, () => { clearTimeout(watchTimer); watchTimer = setTimeout(() => run(importNow), 2000); });
        watcher.on('error', () => {});
      } catch (e) { setStatus({ error: e.code || String(e.message || e) }); }
      run(async () => { await importNow(); await exportNow(); });
    }
    timer = setInterval(tick, TICK);
    if (store.state !== 'active') tick();
  }
  return {
    configure,
    // Merge and write right away ('Synchronise now')
    now: () => (store && store.state !== 'active' ? run(async () => { await store.check(); setStatus({ state: store.state }); }) : Promise.resolve())
      .then(() => (store && store.state === 'active' ? run(async () => { forceApply = true; await importNow(); await exportNow(); }) : null)).then(() => status),
    // The store (WordPress: new password, leaving)
    store: () => store,
    // New values of the synchronised settings (data = { values, ts }, or null = settings are not synchronised); written with the next round
    // (switched on: the settings of the other devices are merged with the next round, even if their files did not change)
    setSettings: (data) => { if (cfg) { if (data && !cfg.settings) forceApply = true; cfg.settings = data || null; settingsChanged = true; } },
    // Write the own file now (before quitting)
    flush: () => (store && store.state === 'active' ? run(exportNow) : Promise.resolve()),
    // After a full update new episodes may be known: merge again with the next round
    afterRefresh: () => { if (cfg) { forceApply = true; run(importNow); } },
    status: () => status,
  };
}

module.exports = { create };
