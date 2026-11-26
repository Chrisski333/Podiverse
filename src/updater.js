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
// Answers: { id, result } or { id, error }. Events in between: { event: 'progress', done, total } (refreshAll),
// { event: 'autoDownload', ids } (new episodes of shows with automatic downloads), { event: 'unreadable', url, text } (see loadFeed).
const DB = require('./db');
const Feeds = require('./feeds');
const { readFeedText } = require('./feedparse');

let db = null, F = null;
const post = (m) => process.parentPort.postMessage(m);

// Runs async tasks with at most max at the same time (like limiter() in main.js)
function limiter(max) {
  let active = 0; const q = [];
  const next = () => { while (active < max && q.length) { active++; const { fn, res, rej } = q.shift(); fn().then(res, rej).finally(() => { active--; next(); }); } };
  return (fn) => new Promise((res, rej) => { q.push({ fn, res, rej }); next(); });
}
const feedLimit = limiter(6);

// Updates one show and reports new episodes of shows with automatic downloads to the main process
async function refresh(id, force) {
  const r = await F.refreshShow(id, force);
  if (r.autoDownload && r.newIds && r.newIds.length) post({ event: 'autoDownload', ids: r.newIds.slice(0, 3) });
  return { newIds: r.newIds || [], autoDownload: !!r.autoDownload };
}

const jobs = {
  init({ db: file, userAgent }) {
    db = DB.open(file);
    db.exec('PRAGMA busy_timeout=5000');
    F = Feeds.create({ db: () => db, userAgent, readFeed: async (text, prev) => readFeedText(text, prev), onUnreadable: (url, text) => post({ event: 'unreadable', url, text }) });
  },
  refresh: ({ show, force }) => refresh(show, force),
  async refreshAll({ ids, force }) {
    let done = 0;
    post({ event: 'progress', done, total: ids.length });
    await Promise.all(ids.map((id) => feedLimit(async () => {
      try { await refresh(id, force); } catch { /* individual feeds are allowed to fail (the failure is recorded in the database) */ }
      post({ event: 'progress', done: ++done, total: ids.length });
    })));
    return { done };
  },
  load: ({ url, opts }) => F.loadFeed(url, opts || {}),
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
    if (m.id) post({ id: m.id, error: String((e && e.message) || e) });
  }
});
