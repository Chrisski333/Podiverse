'use strict';
// Clean-up process: an Electron utility process that main.js starts a few seconds after the first view is on screen. It does the
// clean-up work of the start in its own process, so that it can neither delay the opening of the window nor make the UI stutter:
//   - leftover partial downloads (.part files in the download folders and their podcast sub folders) - only files older than the start of
//     the program, so that downloads that began in the meantime are never touched
//   - chapter and transcript files of the cache that are older than its time limit (see extras.js)
//   - long-unused preview shows: not subscribed, without saved/played/downloaded/queued episodes or episodes in playlists, not updated for
//     an hour; with the synchronisation across devices on, unsubscribed shows are kept (their row records the unsubscription for the other
//     devices)
// It has its own connection to the database (WAL mode; busy_timeout lets it wait for the short write transactions of the other processes).
// Message from the main process: { db, dirs: [download folders], started (ms), syncOn }. Answer: { done: true, ms, parts, shows } or
// { error }; then the process ends.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const Extras = require('./extras');

// Deletes the .part files older than 'before' in a folder and its direct sub folders; returns their number
async function deleteParts(dir, before) {
  const fsp = fs.promises;
  let n = 0;
  const del = async (f) => {
    try { if ((await fsp.stat(f)).mtimeMs < before) { await fsp.unlink(f); n++; } } catch { /* gone or locked */ }
  };
  let list;
  try { list = await fsp.readdir(dir, { withFileTypes: true }); } catch { return 0; } // folder missing
  for (const f of list) {
    const p = path.join(dir, f.name);
    if (f.isDirectory()) {
      try { for (const g of await fsp.readdir(p)) if (g.endsWith('.part')) await del(path.join(p, g)); } catch { /* not readable */ }
    } else if (f.name.endsWith('.part')) await del(p);
  }
  return n;
}

async function run(m) {
  const t0 = Date.now();
  let parts = 0;
  for (const d of [...new Set((m.dirs || []).filter(Boolean))]) parts += await deleteParts(d, m.started);
  const db = new DatabaseSync(m.db);
  let shows = 0;
  try {
    db.exec('PRAGMA busy_timeout=10000');
    Extras.create({ db: () => db }).cleanup();
    // (first the candidates are read - reading never blocks the other processes -, then they are deleted in small transactions with a
    // pause in between, so that the main process and the update process never wait long for the database)
    const ids = db.prepare(`SELECT id FROM shows WHERE subscribed=0 AND NOT EXISTS (SELECT 1 FROM episodes e WHERE e.show_id=shows.id AND
       (e.saved=1 OR e.dl_state IS NOT NULL OR e.position>0 OR e.played=1 OR e.id IN (SELECT episode_id FROM queue) OR e.id IN (SELECT episode_id FROM playlist_items)))
       AND last_refresh < ? AND (sub_ts = 0 OR ? = 0)`).all(Date.now() - 3600e3, m.syncOn ? 1 : 0).map((r) => r.id);
    const del = db.prepare('DELETE FROM shows WHERE id=? AND subscribed=0');
    for (let i = 0; i < ids.length; i += 5) {
      db.exec('BEGIN');
      try { for (const id of ids.slice(i, i + 5)) shows += Number(del.run(id).changes); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
      await new Promise((r) => setTimeout(r, 30));
    }
  } finally { db.close(); }
  return { done: true, ms: Date.now() - t0, parts, shows };
}

process.parentPort.once('message', async ({ data }) => {
  let out;
  try { out = await run(data); } catch (e) { out = { error: String((e && e.message) || e) }; }
  process.parentPort.postMessage(out);
  setTimeout(() => process.exit(0), 50);
});
