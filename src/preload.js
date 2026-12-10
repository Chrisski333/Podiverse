'use strict';
// Preload script: the only bridge between the UI (renderer/) and the main process (main.js).
// The UI runs without Node privileges in a sandbox; it can only call the functions exposed here
// (window.podiverse.*). Each function sends a request to the handler of the same name in main.js and returns a promise.
const { contextBridge, ipcRenderer } = require('electron');

// Creates a function that calls the IPC channel 'ch' with arbitrary arguments
const inv = (ch) => (...a) => ipcRenderer.invoke(ch, ...a);

// Interface 'window.podiverse': platform (operating system), shows (shows/subscriptions), search (search/charts), eps (episodes),
// queue, dl (downloads), opml (import in steps / export), stats (listening statistics and review of the year), history (the view
// 'History': remove an episode, clear), setTitle (window title),
// settings, openExternal (link in the browser) and on (subscribe to events from the main process)
contextBridge.exposeInMainWorld('podiverse', {
  platform: process.platform,
  shows: {
    list: inv('shows:list'), get: inv('shows:get'), preview: inv('shows:preview'), subscribe: inv('shows:subscribe'),
    subscribeId: inv('shows:subscribeId'), unsubscribe: inv('shows:unsubscribe'), setAuto: inv('shows:setAuto'),
    refresh: inv('shows:refresh'), latestEp: inv('shows:latestEp'), info: inv('shows:info'), update: inv('shows:update'), resetInfo: inv('shows:resetInfo'), markAllPlayed: inv('shows:markAllPlayed'),
    search: inv('shows:search'),
  },
  search: { query: inv('search:query'), top: inv('search:top') },
  eps: { count: inv('eps:count'), range: inv('eps:range'), get: inv('eps:get'), progress: inv('eps:progress'), setPlayed: inv('eps:setPlayed'), setSaved: inv('eps:setSaved'), setKeep: inv('eps:setKeep'),
    extras: inv('eps:extras'), chapters: inv('eps:chapters'), transcript: inv('eps:transcript') },
  people: { show: inv('people:show'), get: inv('people:get') },
  update: { state: inv('update:state'), check: inv('update:check') },
  queue: { ids: inv('queue:ids'), add: inv('queue:add'), remove: inv('queue:remove'), clear: inv('queue:clear'), pop: inv('queue:pop'), move: inv('queue:move'), source: inv('queue:source'), saveAs: inv('queue:saveAs') },
  playlists: { list: inv('playlists:list'), get: inv('playlists:get'), create: inv('playlists:create'), rename: inv('playlists:rename'), delete: inv('playlists:delete'),
    add: inv('playlists:add'), remove: inv('playlists:remove'), move: inv('playlists:move'), play: inv('playlists:play') },
  dl: { start: inv('dl:start'), cancel: inv('dl:cancel'), remove: inv('dl:remove'), active: inv('dl:active'), openFolder: inv('dl:openFolder'), shows: inv('dl:shows'), playedCounts: inv('dl:playedCounts'), afterPlayed: inv('dl:afterPlayed'), usage: inv('dl:usage'), rules: inv('dl:rules') },
  opml: { pick: inv('opml:pick'), analyze: inv('opml:analyze'), retry: inv('opml:retry'), cancel: inv('opml:cancel'), run: inv('opml:run'), export: inv('opml:export') },
  discover: { block: inv('discover:block'), blockedCount: inv('discover:blockedCount'), unblockAll: inv('discover:unblockAll') },
  stats: { add: inv('stats:add'), get: inv('stats:get'), review: inv('stats:review') },
  history: { remove: inv('history:remove'), clear: inv('history:clear') },
  setTitle: inv('title:set'),
  setMenu: inv('menu:labels'),
  feed: { saveDebug: inv('feed:saveDebug') },
  setPlaying: inv('app:playing'),
  home: { sections: inv('home:sections'), external: inv('home:external') },
  setAppIcon: inv('app:icon'),
  artDone: inv('art:done'),
  showWindow: inv('app:show'),
  startupTimes: inv('app:startup'),
  perf: inv('app:perf'),
  settings: { get: inv('settings:get'), set: inv('settings:set'), pickDir: inv('settings:pickDir') },
  gpodder: { set: inv('gp:set'), now: inv('gp:now'), status: inv('gp:status') },
  wordpress: { connect: inv('wp:connect'), repass: inv('wp:repass'), off: inv('wp:off'), now: inv('wp:now'), status: inv('wp:status') },
  sync: { candidates: inv('sync:candidates'), choose: inv('sync:choose'), off: inv('sync:off'), now: inv('sync:now'), status: inv('sync:status'), settings: inv('sync:settings') },
  openExternal: inv('open:external'),
  // Receive events from the main process. Only the channels listed here are allowed. Returns: function to unsubscribe.
  on(channel, cb) {
    if (!['data:changed', 'dl:state', 'dl:progress', 'refresh:state', 'opml:progress', 'menu:cmd', 'art:resize', 'notify:new', 'sync:status', 'sync:applied', 'settings:changed', 'update:state', 'gp:status', 'wp:status'].includes(channel)) return () => {};
    const f = (_e, d) => cb(d);
    ipcRenderer.on(channel, f);
    return () => ipcRenderer.removeListener(channel, f);
  },
});
