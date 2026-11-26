'use strict';
// Worker thread of the main process for reading feeds (see parseInWorker in main.js), so that parsing large feeds (thousands of episodes)
// does not block the program. The reading itself is in feedparse.js.
// Messages from main.js: { id, xml, outlines, prevHash }. The reply contains the same id so that main.js can assign it to the right job:
// for OPML files the list of feeds, for feeds the result of readFeedText (with the fingerprint; { unchanged: true } if it equals prevHash).
const { parentPort } = require('worker_threads');
const { parseOutlines, readFeedText } = require('./feedparse');

parentPort.on('message', ({ id, xml, outlines, prevHash }) => {
  try {
    parentPort.postMessage({ id, result: outlines ? parseOutlines(xml) : readFeedText(xml, prevHash) });
  } catch (e) {
    parentPort.postMessage({ id, error: String(e.message || e) });
  }
});
