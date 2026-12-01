'use strict';
// Loading and storing of feeds, shared by the main process (main.js) and the update process (updater.js): network requests with
// redirect tracking, character encoding, writing shows and episodes into the database, duplicate detection, subscribing, updating
// a show, moved and unreachable feeds. create(ctx) returns these functions bound to
//   ctx.db()                 the open database connection of the process
//   ctx.userAgent            identification towards feed servers
//   ctx.readFeed(text, prev) reads a feed text (async; see readFeedText in feedparse.js: { show, episodes, hash } or { unchanged, hash })
//   ctx.onUnreadable(url, t) optional: called with a feed that arrived but could not be read
const { net } = require('electron');
const DB = require('./db');

function create(ctx) {
  // Loads a feed. With ETag/Last-Modified (conditional request) the server answers unchanged feeds with just 304 -> {notModified:true}.
  // Otherwise: the feed text plus ETag/Last-Modified for the next conditional request.
  // GET request for feeds via net.request (not net.fetch): unlike net.fetch it reports every redirect with its status code, which is needed to
  // recognise a permanent move of a feed. Resolves to { status, headers (lower-case names), body (Buffer), hops: [{ code, to }] };
  // rejects on network errors (e.g. 'net::ERR_NAME_NOT_RESOLVED') and after ms milliseconds without completion ('Timeout').
  function httpGet(url, headers, ms = 30000) {
    return new Promise((resolve, reject) => {
      const hops = [];
      const req = net.request({ url, redirect: 'manual' });
      const timer = setTimeout(() => { req.abort(); reject(new Error('Timeout')); }, ms);
      const fail = (e) => { clearTimeout(timer); reject(e); };
      for (const [k, v] of Object.entries(headers)) req.setHeader(k, v);
      req.on('redirect', (code, _method, to) => { hops.push({ code, to }); req.followRedirect(); });
      req.on('response', (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          clearTimeout(timer);
          const h = {}; for (const [k, v] of Object.entries(res.headers)) h[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
          resolve({ status: res.statusCode, headers: h, body: Buffer.concat(chunks), hops });
        });
        res.on('error', fail);
      });
      req.on('error', fail);
      req.end();
    });
  }
  // Loads a feed (conditionally with ETag / Last-Modified if given). Returns { notModified } or { text, etag, lm } and in both cases movedTo:
  // the new address if the feed was reached only through permanent redirects (301/308 on every step), otherwise null.
  async function fetchFeed(url, cond = {}) {
    const headers = { 'User-Agent': ctx.userAgent, Accept: 'application/rss+xml, application/xml, text/xml, */*' };
    if (cond.etag) headers['If-None-Match'] = cond.etag;
    if (cond.lm) headers['If-Modified-Since'] = cond.lm;
    const res = await httpGet(url, headers);
    const movedTo = res.hops.length && res.hops.every((h) => h.code === 301 || h.code === 308) ? res.hops[res.hops.length - 1].to : null;
    if (res.status === 304) return { notModified: true, movedTo };
    if (res.status < 200 || res.status >= 300) throw new Error('HTTP ' + res.status);
    return { text: decodeFeed(res.body, res.headers['content-type']), etag: res.headers.etag || null, lm: res.headers['last-modified'] || null, movedTo };
  }
  // Turns the bytes of a feed into text in the right character encoding. Order: byte order mark, UTF-16 without a mark (recognised by '<'
  // followed by a zero byte), the charset of the Content-Type header, the encoding of the XML declaration, otherwise UTF-8.
  // Many servers declare ISO-8859-1/Windows-1252 although the feed is UTF-8: a declared single-byte encoding is therefore only used if the
  // bytes are not valid UTF-8. (Before, every feed was read as UTF-8, so umlauts of Latin-1 feeds broke and UTF-16 feeds could not be read.)
  function decodeFeed(buf, contentType) {
    const dec = (label, bytes = buf) => { try { return new TextDecoder(label).decode(bytes); } catch { return null; } };
    if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return dec('utf-8', buf.subarray(3));
    if (buf[0] === 0xff && buf[1] === 0xfe) return dec('utf-16le', buf.subarray(2));
    if (buf[0] === 0xfe && buf[1] === 0xff) return dec('utf-16be', buf.subarray(2));
    if (buf[0] === 0x3c && buf[1] === 0 && buf[2] === 0x3f && buf[3] === 0) return dec('utf-16le');
    if (buf[0] === 0 && buf[1] === 0x3c && buf[2] === 0 && buf[3] === 0x3f) return dec('utf-16be');
    const fromHeader = /charset\s*=\s*"?([\w.:-]+)/i.exec(contentType || '');
    const fromDecl = /^\s*<\?xml[^>]*\bencoding\s*=\s*["']?([\w.:-]+)/i.exec(buf.subarray(0, 300).toString('latin1'));
    const label = ((fromHeader && fromHeader[1]) || (fromDecl && fromDecl[1]) || 'utf-8').toLowerCase();
    if (!/^utf-?8$/.test(label)) {
      let utf8 = null;
      try { utf8 = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { /* not valid UTF-8: the declared encoding is right */ }
      // (UTF-16 has already been recognised above by its byte order mark or zero bytes - a feed that only claims to be UTF-16 is not)
      if (utf8 !== null) return utf8;
      if (/^utf-?16/.test(label)) return dec('utf-8');
      const other = dec(label); if (other !== null) return other;
    }
    return dec('utf-8');
  }

  // applyFeed: writes the show and episodes of a parsed feed in one database transaction (all or nothing).
  //   - If the show (same feed URL) does not exist yet, it is created.
  //   - Fields manually changed by the user (see user_edits) are NOT overwritten with feed values ('keep').
  //   - Episodes are inserted/updated via UPSERT (unique by show_id + guid); playback position and downloads are preserved.
  //   - The people of the show and its episodes (table people) are replaced as a whole.
  // Returns: { showId, newIds } - newIds are the ids of newly added episodes (for automatic downloads).
  function applyFeed(feedUrl, parsed, meta, { subscribe } = {}) {
    const db = ctx.db();
    const { show, episodes } = parsed;
    const now = Date.now();
    return DB.tx(db, () => {
      let row = db.prepare('SELECT id, subscribed, user_edits, title, author, description, language, copyright, cats FROM shows WHERE feed_url = ?').get(feedUrl);
      if (!row) {
        const r = db.prepare('INSERT INTO shows(feed_url,added_at) VALUES(?,?)').run(feedUrl, now);
        row = { id: Number(r.lastInsertRowid), subscribed: 0, user_edits: null };
      }
      // ed = set of fields the user changed manually; keep() returns the stored value for such fields instead of the feed value
      const ed = parseEdits(row.user_edits);
      const keep = (f, v) => (ed[f] ? row[f] : v);
      const feedCats = Array.isArray(show.categories) ? show.categories : [];
      // Subscription state: set to 1 when subscribing, otherwise leave unchanged
      const sub = subscribe ? 1 : row.subscribed;
      db.prepare(`UPDATE shows SET title=?, author=?, description=?, image_url=?, link=?, cats=?, language=?, copyright=?, is_video=?, subscribed=?,
        added_at=CASE WHEN ?=1 AND subscribed=0 THEN ? ELSE added_at END, last_refresh=?, etag=?, last_modified=? WHERE id=?`)
        .run(keep('title', DB.n(show.title)), keep('author', DB.n(show.author)), keep('description', DB.n(show.description)), DB.n(show.image), DB.n(show.link),
          ed.cats ? row.cats : JSON.stringify(feedCats),
          keep('language', show.language || ''), keep('copyright', show.copyright || ''),
          show.isVideo, sub, sub, now, now, DB.n(meta.etag), DB.n(meta.lm), row.id);
      // Remember the highest episode id so that newly inserted episodes can be recognised afterwards
      const before = db.prepare('SELECT COALESCE(MAX(id),0) AS m FROM episodes').get().m;
      const ins = db.prepare(`INSERT INTO episodes(show_id,guid,title,snippet,description,pub_date,duration,audio_url,mime,is_video,image_url,season,episode_no,
          chapters_url,chapters_inline,transcripts)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(show_id,guid) DO UPDATE SET title=excluded.title, snippet=excluded.snippet, description=excluded.description,
          audio_url=excluded.audio_url, mime=excluded.mime, is_video=excluded.is_video,
          duration=CASE WHEN excluded.duration>0 THEN excluded.duration ELSE duration END,
          chapters_url=excluded.chapters_url, chapters_inline=excluded.chapters_inline, transcripts=excluded.transcripts
        WHERE title<>excluded.title OR audio_url<>excluded.audio_url OR description<>excluded.description
          OR chapters_url IS NOT excluded.chapters_url OR chapters_inline IS NOT excluded.chapters_inline OR transcripts IS NOT excluded.transcripts`);
      const json = (v) => (v && v.length ? JSON.stringify(v) : null);
      for (const e of episodes) {
        ins.run(row.id, e.guid, e.title, e.snippet, e.description, e.pub, e.duration, e.url, DB.n(e.mime), e.isVideo, DB.n(e.image), DB.n(e.season), DB.n(e.episodeNo),
          DB.n(e.chaptersUrl), json(e.chapters), json(e.transcripts));
      }
      // People (hosts, guests, ...) of the show and its episodes: replaced as a whole with every change of the feed
      db.prepare('DELETE FROM people WHERE show_id=?').run(row.id);
      const insP = db.prepare('INSERT INTO people(show_id, episode_id, name, name_key, role, grp, img, href) VALUES(?,?,?,?,?,?,?,?)');
      const addP = (epId, p) => insP.run(row.id, epId, p.name, p.name.trim().toLowerCase(), p.role || 'host', p.group || '', DB.n(p.img), DB.n(p.href));
      for (const p of show.persons || []) addP(null, p);
      const epIdOf = db.prepare('SELECT id FROM episodes WHERE show_id=? AND guid=?');
      for (const e of episodes) {
        if (!e.persons || !e.persons.length) continue;
        const r = epIdOf.get(row.id, e.guid);
        if (r) for (const p of e.persons) addP(r.id, p);
      }
      const newIds = db.prepare('SELECT id FROM episodes WHERE show_id=? AND id>?').all(row.id, before).map((r) => r.id);
      return { showId: row.id, newIds };
    });
  }

  // Helpers for manually edited podcast information
  // user_edits is a JSON object { field: true } of the fields changed by the user; on errors nothing counts as changed
  const parseEdits = (j) => { try { return JSON.parse(j) || {}; } catch { return {}; } };
  // Categories of a show as a list (JSON array stored in 'cats')
  const catsOf = (s) => { try { const a = JSON.parse(s.cats); return Array.isArray(a) ? a : []; } catch { return []; } };

  // Prevents the same podcast from being subscribed more than once (manually, via search or via OPML import)
  /* ---------- Duplicate detection ---------- */
  // Normalises a feed URL for comparison: no scheme, no leading "www.", no trailing slash, lower case.
  // The results are memoised because big OPML imports compare every entry with every subscribed show (the cache is simply emptied when it grows large).
  const normCache = new Map();
  const normUrl = (u) => {
    const key = String(u);
    let n = normCache.get(key);
    if (n === undefined) {
      // (host with the port if it is not the default one - x.host leaves default ports out)
      try { const x = new URL(key.trim()); n = (x.host.replace(/^www\./i, '') + x.pathname.replace(/\/+$/, '') + x.search).toLowerCase(); }
      catch { n = key.trim().toLowerCase(); }
      if (normCache.size > 50000) normCache.clear();
      normCache.set(key, n);
    }
    return n;
  };
  // Normalise title/author for comparison: lower case, collapse whitespace
  const normName = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  // Looks among the subscribed shows for one with the same (normalised) feed URL
  const findSubscribedByUrl = (url) => {
    const n = normUrl(url);
    return ctx.db().prepare('SELECT id, title, feed_url FROM shows WHERE subscribed=1').all().find((s) => normUrl(s.feed_url) === n) || null;
  };
  // The same podcast under another feed URL (e.g. a redirect through a feed service): same title + author
  const findSubscribedByName = (title, author, exceptId) => {
    const t = normName(title); if (!t) return null;
    return ctx.db().prepare('SELECT id, title, author FROM shows WHERE subscribed=1').all().find((s) => s.id !== exceptId && normName(s.title) === t && normName(s.author) === normName(author)) || null;
  };
  // Uniform result for 'already subscribed': the existing show is returned instead of creating a new one
  const dupResult = (s) => ({ duplicate: true, showId: s.id, title: s.title });

  // Loads a feed and stores it. opts.subscribe=true: also subscribe - duplicates are checked first
  // (once before fetching by URL, once after parsing also by title+author). Without subscribe only a preview show is created.
  async function loadFeed(feedUrl, opts = {}) {
    feedUrl = feedUrl.trim();
    // Only web addresses are allowed (a manipulated OPML file could otherwise smuggle in file:// URLs)
    if (!/^https?:\/\//i.test(feedUrl)) throw new Error('Invalid feed URL');
    if (opts.subscribe) { const d = findSubscribedByUrl(feedUrl); if (d) return dupResult(d); }
    const meta = await fetchFeed(feedUrl);
    // A feed that moved for good (permanent redirect) is stored under its new address right away
    if (meta.movedTo && /^https?:\/\//i.test(meta.movedTo)) feedUrl = meta.movedTo;
    let parsed;
    try { parsed = await ctx.readFeed(meta.text, null); }
    catch (e) { if (ctx.onUnreadable) ctx.onUnreadable(feedUrl, meta.text); throw e; } // (the 'Add feed' window offers to save it)
    if (opts.subscribe) { // the check and the write follow each other synchronously -> no race during a parallel import
      const d = findSubscribedByUrl(feedUrl) || findSubscribedByName(parsed.show.title, parsed.show.author, null);
      if (d) return dupResult(d);
    }
    return applyFeed(feedUrl, parsed, meta, opts);
  }

  /* ---------- Unreachable and moved feeds ---------- */
  // Every update of a show is recorded: on success the failure counters are reset (last_refresh = time of the last successful update),
  // on failure fail_count / first_fail / last_fail / last_error / fail_perm are set. fail_perm = 1 if the error points to a feed that is gone
  // for good: HTTP 404 or 410, a domain that does not exist any more, or a server that returns something other than a podcast feed.
  const PERMANENT_ERR = /HTTP (404|410)\b|ERR_NAME_NOT_RESOLVED|Not a valid podcast feed/;
  // A show counts as permanently unreachable after at least 3 failed attempts in a row if the failures have lasted 3 days with errors of the
  // permanent kind, or 30 days with any errors (e.g. a server that is switched off and only times out). Such shows are not updated at
  // startup any more and at most once a day (see refreshAll); the info window offers to try again or to look for a new address.
  const DEAD_PERM_MS = 3 * 864e5, DEAD_ANY_MS = 30 * 864e5;
  function isDead(s, now = Date.now()) {
    return s.fail_count >= 3 && !!s.first_fail && ((s.fail_perm && now - s.first_fail >= DEAD_PERM_MS) || now - s.first_fail >= DEAD_ANY_MS);
  }
  function recordSuccess(id) {
    ctx.db().prepare('UPDATE shows SET fail_count=0, first_fail=NULL, last_fail=NULL, last_error=NULL, fail_perm=0 WHERE id=?').run(id);
  }
  function recordFailure(id, e) {
    const msg = String((e && e.message) || e).slice(0, 300), now = Date.now();
    ctx.db().prepare('UPDATE shows SET fail_count=fail_count+1, first_fail=COALESCE(first_fail, ?), last_fail=?, last_error=?, fail_perm=? WHERE id=?')
      .run(now, now, msg, PERMANENT_ERR.test(msg) ? 1 : 0, id);
  }
  // Moves a show to a new feed address (permanent redirect or <itunes:new-feed-url>). Not done if the address is the same, not a web address,
  // or already used by a subscribed show. A not subscribed preview of the new address is removed - unless it holds data of the user
  // (downloads, playback positions, saved episodes). Returns the new address or null.
  function moveFeedUrl(id, from, to) {
    const db = ctx.db();
    to = String(to || '').trim();
    if (!/^https?:\/\//i.test(to) || to === from) return null;
    const other = db.prepare('SELECT id, subscribed FROM shows WHERE feed_url=? AND id<>?').get(to, id);
    if (other) {
      if (other.subscribed || db.prepare('SELECT 1 FROM episodes WHERE show_id=? AND (dl_state IS NOT NULL OR position>0 OR saved=1) LIMIT 1').get(other.id)) return null;
      db.prepare('DELETE FROM shows WHERE id=?').run(other.id);
    }
    db.prepare('UPDATE shows SET feed_url=?, etag=NULL, last_modified=NULL WHERE id=?').run(to, id);
    return to;
  }

  // Updates a show. Without 'force' the request is conditional (saves data). Returns { newIds, autoDownload }: the new episodes and whether
  // 'Download new episodes automatically' is on for the show (the main process then starts up to 3 downloads). Success and failure are
  // recorded (see above). A feed that moved for good is
  // followed: a permanent redirect changes the stored address right away; an address announced in <itunes:new-feed-url> is adopted once
  // it has been loaded successfully.
  async function refreshShow(id, force) {
    const db = ctx.db();
    const s = db.prepare('SELECT * FROM shows WHERE id=?').get(id);
    if (!s) return { newIds: [] };
    try {
      const meta = await fetchFeed(s.feed_url, force ? {} : { etag: s.etag, lm: s.last_modified });
      const feedUrl = (meta.movedTo && moveFeedUrl(id, s.feed_url, meta.movedTo)) || s.feed_url;
      // The feed did not change - the server says so (304) or its fingerprint is the same as at the last update: nothing to read or write.
      // (A forced update - 'Refresh' of a single show - reads it anyway.)
      const parsed = meta.notModified ? null : await ctx.readFeed(meta.text, force ? null : s.feed_hash);
      if (!parsed || parsed.unchanged) {
        db.prepare('UPDATE shows SET last_refresh=? WHERE id=?').run(Date.now(), id);
        recordSuccess(id);
        return { newIds: [] };
      }
      const r = applyFeed(feedUrl, parsed, meta);
      db.prepare('UPDATE shows SET feed_hash=? WHERE id=?').run(parsed.hash, id);
      recordSuccess(id);
      const nu = parsed.show.newFeedUrl;
      if (nu && /^https?:\/\//i.test(nu) && normUrl(nu) !== normUrl(feedUrl)) {
        try {
          const m2 = await fetchFeed(nu);
          const p2 = await ctx.readFeed(m2.text, null);
          const moved = moveFeedUrl(id, feedUrl, m2.movedTo || nu);
          if (moved) r.newIds.push(...applyFeed(moved, p2, m2).newIds);
        } catch { /* the announced address does not work (yet): keep the old one */ }
      }
      return { ...r, autoDownload: !!(s.subscribed && s.auto_download) };
    } catch (e) {
      recordFailure(id, e);
      throw e;
    }
  }

  return { httpGet, fetchFeed, decodeFeed, applyFeed, parseEdits, catsOf, normUrl, normName, findSubscribedByUrl, findSubscribedByName, dupResult,
    loadFeed, isDead, recordSuccess, recordFailure, moveFeedUrl, refreshShow };
}

module.exports = { create };
