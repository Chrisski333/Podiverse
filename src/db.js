'use strict';
// Database layer of Podiverse. Uses the SQLite module built into Node/Electron (node:sqlite) - it is synchronous, needs no native extra library
// and therefore behaves the same on Windows, macOS and Linux. Contains the schema, transactions and the queries for episode lists.
const { DatabaseSync } = require('node:sqlite');

// Table schema. 'IF NOT EXISTS' makes creating it on every start harmless.
const SCHEMA = `
-- Shows (podcasts). A row also exists for non-subscribed previews (subscribed = 0).
CREATE TABLE IF NOT EXISTS shows(
  id INTEGER PRIMARY KEY,
  -- Address of the RSS feed (unique)
  feed_url TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL DEFAULT '',
  author TEXT DEFAULT '',
  description TEXT DEFAULT '',
  image_url TEXT,
  link TEXT,
  -- Copyright notice from the feed
  copyright TEXT NOT NULL DEFAULT '',
  -- Language code of the feed's main language, e.g. 'en' ('' = unknown)
  language TEXT NOT NULL DEFAULT '',
  -- Categories as a JSON array of names, e.g. ["News","Technology"]
  cats TEXT NOT NULL DEFAULT '[]',
  -- JSON object { field: true } of the fields the user edited manually (feed updates do not overwrite them)
  user_edits TEXT,
  -- 1 = video podcast
  is_video INTEGER NOT NULL DEFAULT 0,
  -- 1 = subscribed
  subscribed INTEGER NOT NULL DEFAULT 0,
  -- 1 = download new episodes automatically
  auto_download INTEGER NOT NULL DEFAULT 0,
  -- Time of subscribing (ms since 1970)
  added_at INTEGER NOT NULL DEFAULT 0,
  -- Time of the last update of the feed by the program
  last_refresh INTEGER,
  -- ETag / Last-Modified of the feed for conditional requests (the server answers just 304 if nothing changed)
  etag TEXT,
  last_modified TEXT,
  -- Update failures since the last successful update (last_refresh): number of failed attempts in a row, time of the first and the last
  -- of them, the last error message and fail_perm = 1 if that error points to a feed that is gone for good (see isDead in main.js)
  fail_count INTEGER NOT NULL DEFAULT 0,
  first_fail INTEGER,
  last_fail INTEGER,
  last_error TEXT,
  fail_perm INTEGER NOT NULL DEFAULT 0,
  -- Fingerprint of the feed text at the last update (see feedworker.js): an unchanged feed is neither parsed nor written again
  feed_hash TEXT,
  -- 1 = show a notification when new episodes of this show arrive (if notifications of new episodes are on in the settings)
  notify INTEGER NOT NULL DEFAULT 1
);
-- Fast access to the subscribed shows
CREATE INDEX IF NOT EXISTS idx_shows_sub ON shows(subscribed);

-- Episodes. Together with show_id the guid (unique id from the feed) forms the key - so episodes are not created twice on updates.
CREATE TABLE IF NOT EXISTS episodes(
  id INTEGER PRIMARY KEY,
  show_id INTEGER NOT NULL REFERENCES shows(id) ON DELETE CASCADE,
  guid TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  snippet TEXT DEFAULT '',
  description TEXT DEFAULT '',
  -- Publication date (ms since 1970)
  pub_date INTEGER NOT NULL DEFAULT 0,
  -- Length in seconds (0 = unknown)
  duration INTEGER NOT NULL DEFAULT 0,
  -- Address of the audio/video file
  audio_url TEXT NOT NULL,
  mime TEXT,
  is_video INTEGER NOT NULL DEFAULT 0,
  image_url TEXT,
  season INTEGER,
  episode_no INTEGER,
  -- 1 = played
  played INTEGER NOT NULL DEFAULT 0,
  -- Playback position in seconds
  position REAL NOT NULL DEFAULT 0,
  -- Time of the last playback (for 'Continue listening')
  last_played INTEGER,
  -- 1 = saved
  saved INTEGER NOT NULL DEFAULT 0,
  saved_at INTEGER,
  -- Download state: NULL, 'queued', 'downloading' or 'done'; dl_path = file on disk, dl_size/dl_at = size/time
  dl_state TEXT,
  dl_path TEXT,
  dl_size INTEGER,
  dl_at INTEGER,
  -- 1 = keep this download permanently: it is never deleted automatically after playing (set by the user, or automatically for
  -- episodes that were already played when they were downloaded)
  dl_keep INTEGER NOT NULL DEFAULT 0,
  UNIQUE(show_id, guid)
);
-- Indexes for the list views (show, latest, downloaded, saved, in progress) - partial indexes (WHERE ...) stay small
CREATE INDEX IF NOT EXISTS idx_ep_show_date ON episodes(show_id, pub_date DESC);
CREATE INDEX IF NOT EXISTS idx_ep_date ON episodes(pub_date DESC);
CREATE INDEX IF NOT EXISTS idx_ep_dl ON episodes(dl_at DESC) WHERE dl_state IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ep_saved ON episodes(saved_at DESC) WHERE saved = 1;
CREATE INDEX IF NOT EXISTS idx_ep_cont ON episodes(last_played DESC) WHERE position > 5 AND played = 0;
-- Last listening per podcast ('Listen now': next episode, not heard in a while)
CREATE INDEX IF NOT EXISTS idx_ep_heard ON episodes(show_id, last_played) WHERE last_played IS NOT NULL;

-- Listening statistics: seconds listened per day and episode. Deliberately without a foreign key so that the statistics survive even if a show is removed later.
CREATE TABLE IF NOT EXISTS listen_log(
  -- local day in the format YYYY-MM-DD
  day TEXT NOT NULL,
  episode_id INTEGER NOT NULL,
  show_id INTEGER NOT NULL,
  -- Show title at the time of listening (fallback if the show no longer exists)
  show_title TEXT,
  seconds REAL NOT NULL DEFAULT 0,
  PRIMARY KEY(day, episode_id)
);
CREATE INDEX IF NOT EXISTS idx_listen_show ON listen_log(show_id);

-- Podcasts the user does not want to be suggested in 'Discover' any more. feed_url_norm = feed address in the normalised form of normUrl() in main.js.
CREATE TABLE IF NOT EXISTS discover_blocked(
  feed_url_norm TEXT PRIMARY KEY,
  title TEXT,
  blocked_at INTEGER NOT NULL
);

-- Queue 'Up next': ord defines the order (smallest value = next episode)
CREATE TABLE IF NOT EXISTS queue(
  ord INTEGER PRIMARY KEY,
  episode_id INTEGER NOT NULL UNIQUE REFERENCES episodes(id) ON DELETE CASCADE
);
`;

// Opens (or creates) the database file and sets it up:
//   WAL journal + synchronous=NORMAL  -> fast writes, still safe on a crash
//   foreign_keys=ON                   -> episodes are deleted together with their show (ON DELETE CASCADE)
//   temp_store/cache_size             -> large lists stay smooth
//   busy_timeout                      -> the main process and the update process (updater.js) wait for each other's short write
//                                        transactions instead of failing
// Then the schema is created.
function open(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-32000; PRAGMA busy_timeout=5000;');
  db.exec(SCHEMA);
  // Columns added by later versions are added to database files of earlier versions: dl_keep (1.4), the update failure columns (1.5.3),
  // feed_hash (1.6.2), notify (1.6.3)
  const addCols = (table, cols) => {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
    for (const [name, def] of cols) if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
  };
  addCols('episodes', [['dl_keep', 'INTEGER NOT NULL DEFAULT 0']]);
  addCols('shows', [['fail_count', 'INTEGER NOT NULL DEFAULT 0'], ['first_fail', 'INTEGER'], ['last_fail', 'INTEGER'], ['last_error', 'TEXT'], ['fail_perm', 'INTEGER NOT NULL DEFAULT 0'],
    ['feed_hash', 'TEXT'], ['notify', 'INTEGER NOT NULL DEFAULT 1']]);
  return db;
}

// Runs fn() in a transaction: COMMIT on success, ROLLBACK on error (the database stays unchanged) and the error is rethrown.
// All writes of a feed happen in one go - that is much faster than individual writes.
function tx(db, fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
}

// undefined -> null (SQLite does not accept undefined as a parameter)
const n = (v) => (v === undefined ? null : v);

// Columns that are enough for episode lists. Long texts (description) are deliberately NOT loaded - that keeps lists with thousands of episodes fast.
const LIGHT = `e.id, e.show_id, e.title, e.snippet, e.pub_date, e.duration, e.is_video, e.played, e.position,
  e.saved, e.dl_state, e.dl_keep, e.image_url, s.title AS show_title, s.image_url AS show_image`;

// Sort orders of the 'downloads' view (the value of sc.sort selects one; the keys are the ones used by the UI)
const DL_SORTS = {
  dlDesc: 'e.dl_at DESC', dlAsc: 'e.dl_at ASC',
  titleAsc: 'e.title COLLATE NOCASE ASC', titleDesc: 'e.title COLLATE NOCASE DESC',
  pubAsc: 'e.pub_date ASC', pubDesc: 'e.pub_date DESC',
};

// Search condition for the text 'q' in the fields chosen by the user. fields = { name, eps, desc } (missing = all three):
//   name = podcast name (show title), eps = episode title, desc = podcast description (show description and the start of the episode
//   description, the 'snippet' - the full episode descriptions are deliberately not searched because that would be slow in large libraries).
// Returns { sql, params } or null if there is no search text. If no field is chosen, nothing can match ('0').
function searchCond(q, fields) {
  q = String(q || '').trim();
  if (!q) return null;
  const f = fields || {};
  const on = (k) => f[k] !== false;
  // Prepare the search text for LIKE: escape the special characters \ % _ so that they are searched literally
  const like = '%' + q.replace(/[\\%_]/g, (m) => '\\' + m) + '%';
  const parts = [];
  if (on('name')) parts.push("s.title LIKE ? ESCAPE '\\'");
  if (on('eps')) parts.push("e.title LIKE ? ESCAPE '\\'");
  if (on('desc')) parts.push("s.description LIKE ? ESCAPE '\\'", "e.snippet LIKE ? ESCAPE '\\'");
  if (!parts.length) return { sql: '0', params: [] };
  return { sql: '(' + parts.join(' OR ') + ')', params: parts.map(() => like) };
}

// scope(): translates the description of a view into SQL parts. sc.kind selects the view:
//   show        all episodes of a show (sc.showId)
//   latest      newest episodes of all subscriptions, published at sc.since or later (the period chosen in the settings; 0 = all)
//   downloads   running/waiting downloads first, then the downloaded episodes in the order sc.sort (see DL_SORTS; default: most recently downloaded first)
//   saved       saved episodes
//   queue       the queue in its order
// sc.q / sc.fields: optional search text and the fields it is searched in (see searchCond). The search only looks at the entries the view
// shows without a search: for a view with an upper limit (cap) it searches within those entries, not beyond them.
// sc.showIds / sc.langs / sc.cats / sc.played: optional filters (lists of podcast ids, language codes, category names, and 'played' / 'unplayed').
// 'cap' limits the list length (0 = unlimited).
function scope(sc) {
  let from = 'FROM episodes e JOIN shows s ON s.id = e.show_id';
  const where = [], params = [];
  let order = 'e.pub_date DESC, e.id DESC';
  let cap = 0;
  switch (sc.kind) {
    case 'show': where.push('e.show_id = ?'); params.push(sc.showId); break;
    case 'latest': where.push('s.subscribed = 1'); if (sc.since > 0) { where.push('e.pub_date >= ?'); params.push(sc.since); } break;
    case 'downloads': where.push('e.dl_state IS NOT NULL'); order = "(e.dl_state = 'done'), " + (DL_SORTS[sc.sort] || DL_SORTS.dlDesc) + ', e.id'; break;
    case 'saved': where.push('e.saved = 1'); order = 'e.saved_at DESC'; break;
    // (the queue drives the query - CROSS JOIN fixes the order; otherwise SQLite may scan all episodes and look each one up in the queue,
    // which with a search text took 0.4 s instead of under 1 ms in a library of 300,000 episodes)
    case 'queue': from = 'FROM queue q CROSS JOIN episodes e ON e.id = q.episode_id JOIN shows s ON s.id = e.show_id'; order = 'q.ord'; break;
    default: where.push('0');
  }
  // Optional filters (used by the 'Downloads' view): sc.showIds = podcasts, sc.langs = languages, sc.cats = categories (any hit counts),
  // sc.played = list that may contain 'played' and 'unplayed' (exactly one of them filters; none or both means all episodes)
  const list = (a) => (Array.isArray(a) ? a.slice(0, 500) : []);
  const pl = list(sc.played);
  if (pl.includes('played') !== pl.includes('unplayed')) where.push(pl.includes('played') ? 'e.played = 1' : 'e.played = 0');
  const ids = list(sc.showIds).map(Number).filter(Number.isInteger);
  if (ids.length) { where.push(`e.show_id IN (${ids.map(() => '?').join(',')})`); params.push(...ids); }
  const langs = list(sc.langs).map(String);
  if (langs.length) { where.push(`s.language IN (${langs.map(() => '?').join(',')})`); params.push(...langs); }
  const cats = list(sc.cats).map(String);
  if (cats.length) { where.push(`EXISTS (SELECT 1 FROM json_each(s.cats) WHERE value IN (${cats.map(() => '?').join(',')}))`); params.push(...cats); }
  const sq = searchCond(sc.q, sc.fields);
  if (sq) {
    // A view with an upper limit: first determine the entries it shows (the newest 'cap' ones), then search only among them
    if (cap) {
      where.splice(0, where.length, `e.id IN (SELECT e.id ${from} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${order} LIMIT ${cap})`);
      cap = 0;
    }
    where.push(sq.sql); params.push(...sq.params);
  }
  return { from, where: where.length ? 'WHERE ' + where.join(' AND ') : '', params, order, cap };
}

// Number of entries of a view (respecting the upper limit 'cap')
function count(db, sc) {
  const s = scope(sc);
  const inner = `SELECT 1 ${s.from} ${s.where}${s.cap ? ' LIMIT ' + s.cap : ''}`;
  return db.prepare(`SELECT COUNT(*) AS c FROM (${inner})`).get(...s.params).c;
}

// One section (offset/limit) of a view - the UI only loads the currently visible pages on demand (virtual list)
function range(db, sc, offset, limit) {
  const s = scope(sc);
  if (s.cap) limit = Math.max(0, Math.min(limit, s.cap - offset));
  return db.prepare(`SELECT ${LIGHT} ${s.from} ${s.where} ORDER BY ${s.order} LIMIT ? OFFSET ?`).all(...s.params, limit, offset);
}

// Search in the subscribed shows ('Shows' view): ids of the shows that contain the text q in the fields chosen by the user
// (fields = { name, eps, desc }, missing = all three): name = show title, eps = the title of one of its episodes,
// desc = the show description or the start of one of its episode descriptions (the same fields as searchCond).
// The episodes are searched in one pass (before: one pass per show - 1.5 s instead of 0.13 s with 300,000 episodes).
function searchShows(db, q, fields) {
  q = String(q || '').trim(); if (!q) return [];
  const f = fields || {}, on = (k) => f[k] !== false;
  const like = '%' + q.replace(/[\\%_]/g, (m) => '\\' + m) + '%';
  const ids = new Set();
  const showConds = [...(on('name') ? ["title LIKE ? ESCAPE '\\'"] : []), ...(on('desc') ? ["description LIKE ? ESCAPE '\\'"] : [])];
  if (showConds.length) for (const r of db.prepare(`SELECT id FROM shows WHERE subscribed = 1 AND (${showConds.join(' OR ')})`).all(...showConds.map(() => like))) ids.add(r.id);
  const epConds = [...(on('eps') ? ["e.title LIKE ? ESCAPE '\\'"] : []), ...(on('desc') ? ["e.snippet LIKE ? ESCAPE '\\'"] : [])];
  if (epConds.length) {
    for (const r of db.prepare(`SELECT DISTINCT e.show_id FROM episodes e JOIN shows s ON s.id = e.show_id WHERE s.subscribed = 1 AND (${epConds.join(' OR ')})`)
      .all(...epConds.map(() => like))) ids.add(r.show_id);
  }
  return [...ids];
}

module.exports = { open, tx, n, count, range, searchCond, searchShows, LIGHT };
