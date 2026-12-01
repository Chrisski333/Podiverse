'use strict';
// Synchronisation with podcast apps on other devices through the gpodder protocol - e.g. AntennaPod (Android). Runs in the update process
// (updater.js). Two kinds of servers:
//   'nextcloud'  Nextcloud with the app 'GPodder Sync' (…/index.php/apps/gpoddersync): user name + app password of the Nextcloud
//   'gpodder'    gpodder.net or a compatible server (API 2, e.g. oPodSync): user name + password; Podiverse registers itself as a device
// Synchronised:
//   subscriptions    in both directions. The first synchronisation joins both lists (nothing is removed); afterwards subscribing /
//                    unsubscribing on one side is taken over by the other.
//   playback state   'play' actions: position in seconds, total length; an episode played to the end counts as played. Taken over if newer
//                    than the change here (time stamps pos_ts / played_ts, see db.js). Episodes are recognised by their guid or the address
//                    of the audio file within the podcast (feed address, normalised).
// The server returns changes 'since' a time stamp of its own; these time stamps and the time of the last upload are kept in the table
// sync_meta ('gp_subs', 'gp_eps', 'gp_push'). Actions for episodes that are not known here yet (the feed was not updated yet) are kept in
// the table gp_pending and tried again with the next rounds (for 30 days).
// Changes made here are uploaded: subscriptions whose sub_ts is newer than the last upload, playback positions / played marks whose pos_ts /
// played_ts is newer - except the ones that came from the server in the same round (no echo).
const DB = require('./db');

const PENDING_DAYS = 30;
const CHUNK = 500; // actions per upload

// ctx = { db: () => database, F: feed functions (feeds.js), fetch(url, opts), post(message) }
function create(ctx) {
  const db = () => ctx.db();
  const { F } = ctx;
  let cfg = null; // { service, server, user, pass, deviceId, deviceName }
  let status = { on: false };
  let running = null;
  const meta = (k) => { const r = db().prepare('SELECT v FROM sync_meta WHERE k=?').get(k); return r ? r.v : 0; };
  const setMeta = (k, v) => db().prepare('INSERT INTO sync_meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, v);
  const setStatus = (p) => { status = { ...status, ...p }; ctx.post({ event: 'gpStatus', status }); };

  /* ---------- Requests ---------- */
  const base = () => {
    const s = String(cfg.server || '').trim().replace(/\/+$/, '');
    if (cfg.service === 'nextcloud') return s.replace(/\/index\.php$/, '') + '/index.php/apps/gpoddersync';
    return s || 'https://gpodder.net';
  };
  const user = () => encodeURIComponent(cfg.user);
  async function call(method, path, body) {
    const res = await ctx.fetch(base() + path, {
      method,
      headers: { Authorization: 'Basic ' + Buffer.from(cfg.user + ':' + cfg.pass).toString('base64'), 'Content-Type': 'application/json', Accept: 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 401 || res.status === 403) throw Object.assign(new Error('Login failed'), { code: 'AUTH' });
    if (res.status === 404) throw Object.assign(new Error('Not found (HTTP 404)'), { code: 'NOTFOUND' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const text = await res.text();
    try { return text ? JSON.parse(text) : {}; } catch { throw new Error('No gpodder server (answer is not JSON)'); }
  }
  const dev = () => encodeURIComponent(cfg.deviceId);
  const getSubs = (since) => (cfg.service === 'nextcloud' ? call('GET', `/subscriptions?since=${since}`) : call('GET', `/api/2/subscriptions/${user()}/${dev()}.json?since=${since}`));
  const putSubs = (add, remove) => (cfg.service === 'nextcloud' ? call('POST', '/subscription_change/create', { add, remove }) : call('POST', `/api/2/subscriptions/${user()}/${dev()}.json`, { add, remove }));
  const getActions = (since) => (cfg.service === 'nextcloud' ? call('GET', `/episode_action?since=${since}`) : call('GET', `/api/2/episodes/${user()}.json?since=${since}&aggregated=true`));
  const putActions = (list) => (cfg.service === 'nextcloud' ? call('POST', '/episode_action/create', list) : call('POST', `/api/2/episodes/${user()}.json`, list));
  // gpodder.net: register this device (name and type), so that it appears in the account
  const register = () => (cfg.service === 'nextcloud' ? Promise.resolve() : call('POST', `/api/2/devices/${user()}/${dev()}.json`, { caption: cfg.deviceName, type: 'desktop' }));

  // Time of an action: 'YYYY-MM-DDTHH:MM:SS' in UTC (the protocol writes no time zone) -> ms; and back
  const parseTime = (s) => { const t = Date.parse(/Z|[+-]\d\d:?\d\d$/.test(s || '') ? s : (s || '') + 'Z'); return Number.isFinite(t) ? t : 0; };
  const fmtTime = (ms) => new Date(ms).toISOString().slice(0, 19);

  /* ---------- Subscriptions ---------- */
  async function syncSubs(first, applied) {
    const d = db();
    const since = first ? 0 : meta('gp_subs');
    const r = await getSubs(since);
    const local = new Map(d.prepare('SELECT id, feed_url, subscribed FROM shows').all().map((s) => [F.normUrl(s.feed_url), s]));
    let changed = false;
    // subscribed elsewhere: subscribe here (the feed is loaded)
    for (const url of r.add || []) {
      const s = local.get(F.normUrl(url));
      if (s && s.subscribed) continue;
      if (!/^https?:\/\//i.test(url)) continue;
      try { const x = await F.loadFeed(url, { subscribe: true }); if (x && x.showId) { applied.shows.add(x.showId); changed = true; } } catch { /* feed not loadable */ }
    }
    // unsubscribed elsewhere (not with the first synchronisation, which only joins the lists)
    if (!first) {
      for (const url of r.remove || []) {
        const s = local.get(F.normUrl(url));
        if (!s || !s.subscribed) continue;
        d.prepare('UPDATE shows SET subscribed=0, auto_download=0 WHERE id=?').run(s.id);
        applied.shows.add(s.id); changed = true;
      }
    }
    if (Number.isFinite(r.timestamp)) setMeta('gp_subs', r.timestamp);
    return changed;
  }
  async function pushSubs(first, since, applied) {
    const rows = db().prepare(first ? 'SELECT id, feed_url, subscribed FROM shows WHERE subscribed=1' : 'SELECT id, feed_url, subscribed FROM shows WHERE sub_ts > ?').all(...(first ? [] : [since]));
    const add = [], remove = [];
    for (const s of rows) { if (applied.shows.has(s.id) || !/^https?:\/\//i.test(s.feed_url)) continue; (s.subscribed ? add : remove).push(s.feed_url); }
    if (!add.length && !remove.length) return;
    const r = await putSubs(add, remove);
    if (r && Number.isFinite(r.timestamp) && !first) { /* (the next download starts at the server's own time stamp anyway) */ }
  }

  /* ---------- Episode actions ---------- */
  // Local episode of an action: podcast by feed address, episode by guid, otherwise by the audio address (with and without query)
  function findEpisode(a, shows) {
    const s = shows.get(F.normUrl(a.podcast || '')); if (!s) return null;
    const d = db();
    if (a.guid) { const e = d.prepare('SELECT * FROM episodes WHERE show_id=? AND guid=?').get(s.id, String(a.guid)); if (e) return e; }
    const url = String(a.episode || ''); if (!url) return null;
    return d.prepare('SELECT * FROM episodes WHERE show_id=? AND audio_url=?').get(s.id, url)
      || d.prepare("SELECT * FROM episodes WHERE show_id=? AND (CASE WHEN instr(audio_url,'?')>0 THEN substr(audio_url,1,instr(audio_url,'?')-1) ELSE audio_url END) = ?").get(s.id, url.split('?')[0]);
  }
  // Applies 'play' actions (the newest per episode); returns { eps: changed ids, played: ids that became played, rest: unknown episodes }
  function applyActions(actions, applied) {
    const d = db();
    const shows = new Map(d.prepare('SELECT id, feed_url FROM shows').all().map((s) => [F.normUrl(s.feed_url), s]));
    const newest = new Map();
    for (const a of actions) {
      if (!a || String(a.action).toLowerCase() !== 'play' || !a.podcast || !a.episode) continue;
      const t = parseTime(a.timestamp); const k = a.podcast + '\n' + a.episode;
      const o = newest.get(k); if (!o || t >= o.t) newest.set(k, { a, t });
    }
    const out = { eps: [], played: [], rest: [] };
    DB.tx(d, () => {
      for (const { a, t } of newest.values()) {
        const e = findEpisode(a, shows);
        if (!e) { out.rest.push(a); continue; }
        const pos = Math.max(0, Number(a.position) || 0), total = Number(a.total) || e.duration || 0;
        // played to the end (at most 10 seconds or 2 % before the end)
        const done = total > 0 && pos >= total - Math.max(10, total * 0.02);
        if (done) {
          if (t > e.played_ts && !e.played) { d.prepare('UPDATE episodes SET played=1, played_ts=?, position=0, pos_ts=MAX(pos_ts, ?), last_played=MAX(COALESCE(last_played,0), ?) WHERE id=?').run(t, t, t, e.id); out.eps.push(e.id); out.played.push(e.id); applied.eps.add(e.id); }
        } else if (t > e.pos_ts && Math.abs(pos - e.position) >= 2) {
          d.prepare('UPDATE episodes SET position=?, pos_ts=?, last_played=MAX(COALESCE(last_played,0), ?), duration=CASE WHEN duration=0 AND ?>0 THEN ? ELSE duration END WHERE id=?').run(pos, t, t, total, total, e.id);
          if (e.played && t > e.played_ts) d.prepare('UPDATE episodes SET played=0, played_ts=? WHERE id=?').run(t, e.id);
          out.eps.push(e.id); applied.eps.add(e.id);
        }
      }
    });
    return out;
  }
  async function syncActions(first, applied) {
    const d = db();
    const r = await getActions(first ? 0 : meta('gp_eps'));
    // actions kept from earlier rounds come first, the new ones after them (so the newer wins)
    const pending = d.prepare('SELECT id, data FROM gp_pending').all();
    const old = pending.map((p) => { try { return JSON.parse(p.data); } catch { return null; } }).filter(Boolean);
    const res = applyActions([...old, ...(r.actions || [])], applied);
    DB.tx(d, () => {
      d.prepare('DELETE FROM gp_pending').run();
      const ins = d.prepare('INSERT INTO gp_pending(data, at) VALUES(?, ?)');
      for (const a of res.rest) if (Date.now() - parseTime(a.timestamp) < PENDING_DAYS * 864e5) ins.run(JSON.stringify(a), Date.now());
    });
    if (Number.isFinite(r.timestamp)) setMeta('gp_eps', r.timestamp);
    return res;
  }
  async function pushActions(first, since, applied) {
    const rows = db().prepare(`SELECT e.id, e.guid, e.audio_url, e.position, e.duration, e.played, e.pos_ts, e.played_ts, s.feed_url FROM episodes e JOIN shows s ON s.id = e.show_id
      WHERE ${first ? '(e.position > 0 OR e.played = 1) AND (e.pos_ts > 0 OR e.played_ts > 0)' : '(e.pos_ts > ? OR e.played_ts > ?)'}`).all(...(first ? [] : [since, since]));
    const list = [];
    for (const e of rows) {
      if (applied.eps.has(e.id) || !/^https?:\/\//i.test(e.audio_url)) continue;
      const total = Math.round(e.duration || 0);
      let position;
      if (e.played) { if (!total) continue; position = total; } // played: position at the end
      else if (e.position > 0) position = Math.round(e.position);
      else continue; // (reset to the start: the protocol has no action for that)
      list.push({ podcast: e.feed_url, episode: e.audio_url, guid: e.guid, action: 'play', timestamp: fmtTime(Math.max(e.pos_ts, e.played_ts) || Date.now()),
        started: 0, position, total: total || position, device: cfg.deviceId });
    }
    for (let i = 0; i < list.length; i += CHUNK) await putActions(list.slice(i, i + CHUNK));
    return list.length;
  }

  /* ---------- A round ---------- */
  async function runOnce() {
    if (!cfg) return status;
    const first = !meta('gp_push');
    const started = Date.now(), since = meta('gp_push');
    const applied = { shows: new Set(), eps: new Set() };
    setStatus({ busy: true });
    try {
      if (first) await register();
      const subsChanged = await syncSubs(first, applied);
      const act = await syncActions(first, applied);
      await pushSubs(first, since, applied);
      const pushed = await pushActions(first, since, applied);
      setMeta('gp_push', started);
      if (subsChanged || act.eps.length) ctx.post({ event: 'syncApplied', eps: act.eps, played: act.played });
      setStatus({ busy: false, at: Date.now(), error: null, pushed });
    } catch (e) {
      setStatus({ busy: false, error: e.code || String((e && e.message) || e) });
    }
    return status;
  }
  const run = () => (running ||= runOnce().finally(() => { running = null; }));

  return {
    // c = { service, server, user, pass, deviceId, deviceName } or null (off); reset = account changed: start again (as a first synchronisation)
    configure(c, reset) {
      cfg = c && c.service && c.user ? c : null;
      if (reset) { for (const k of ['gp_subs', 'gp_eps', 'gp_push']) setMeta(k, 0); db().prepare('DELETE FROM gp_pending').run(); }
      status = cfg ? { on: true, service: cfg.service, at: 0, error: null } : { on: false };
      ctx.post({ event: 'gpStatus', status });
    },
    run,
    status: () => status,
  };
}

module.exports = { create };
