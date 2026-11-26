'use strict';
// Worker thread that builds the sections of 'Listen now' (see home.js) so that the main process - and with it the whole program -
// never waits for these queries. It has its own read-only connection to the database (possible at the same time as the main process's
// connection thanks to the WAL journal). Message in: { id, file, opts }; message out: { id, result } or { id, error }.
const { parentPort } = require('worker_threads');
const { DatabaseSync } = require('node:sqlite');
const Home = require('./home');

let db = null;
parentPort.on('message', ({ id, file, opts }) => {
  try {
    if (!db) { db = new DatabaseSync(file, { readOnly: true }); db.exec('PRAGMA busy_timeout=3000'); }
    parentPort.postMessage({ id, result: Home.build(db, opts || {}) });
  } catch (e) {
    parentPort.postMessage({ id, error: String((e && e.message) || e) });
  }
});
