'use strict';
// Worker thread for read-only queries that can take a while in large libraries, so that the main process - and with it the whole program -
// never waits for them: the sections of 'Recommendations' (home.js), the search in the subscribed shows and the episode lists with a search
// text (db.js). It has its own read-only connection to the database (possible at the same time as the main process's connection thanks
// to the WAL journal). Message in: { id, file, op, args }; message out: { id, result } or { id, error }.
const { parentPort } = require('worker_threads');
const { DatabaseSync } = require('node:sqlite');
const DB = require('./db');
const Home = require('./home');

const ops = {
  home: (db, { opts }) => Home.build(db, opts || {}),
  searchShows: (db, { q, fields }) => DB.searchShows(db, q, fields),
  count: (db, { sc }) => DB.count(db, sc),
  range: (db, { sc, off, lim }) => DB.range(db, sc, off, lim),
};
let db = null;
parentPort.on('message', ({ id, file, op, args }) => {
  try {
    if (!db) { db = new DatabaseSync(file, { readOnly: true }); db.exec('PRAGMA busy_timeout=3000'); }
    parentPort.postMessage({ id, result: ops[op](db, args || {}) });
  } catch (e) {
    parentPort.postMessage({ id, error: String((e && e.message) || e) });
  }
});
