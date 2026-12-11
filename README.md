# CastSpace

Subscribe to, download and listen to podcasts - audio **and** video. The look and feel follow Apple Podcasts.
Runs on Windows, macOS and Linux (Electron). The UI is available in 11 languages.

## Get the code on a new computer

Requirements: [Git](https://git-scm.com/) and [Node.js](https://nodejs.org/) (LTS, includes npm).

```
git clone <repository URL>
cd CastSpace
npm install
```

`node_modules/`, `dist/` and `release/` are not in the repository (see `.gitignore`); `npm install` restores the dependencies,
the build commands below recreate the packages.

## Run

```
npm install
npm start
```

Build installable packages (on the respective system, or via CI):

```
npm run dist:win     # NSIS installer + portable .exe
npm run dist:mac     # .dmg + .zip (universal: Apple silicon + Intel)
npm run dist:linux   # AppImage + .deb + .rpm + Arch package (.pkg.tar.xz); needs rpmbuild (rpm) and bsdtar (libarchive-tools)
npm run icon         # regenerate build/icon.png and build/icon-mac.png from renderer/icon.svg
```

All three platforms can also be built on GitHub: the workflow `.github/workflows/build.yml` (Actions tab -> "Build" -> "Run workflow",
or push a tag such as `v1.5.1`, or push to `main` or a `main-*` branch with `[build]` in the commit message) builds macOS (one universal app for Apple silicon and Intel),
Windows and Linux and publishes the packages as a GitHub release named after the version (e.g. `v2.3.0`; building a version again
replaces its files). Releases do not use the storage for Actions artifacts. The newest release is kept; older ones are deleted 7 days
after a newer one appeared, at most 10 are kept (also daily, once the workflow is on the default branch).

On Windows, electron-builder can fail with "path too long" errors when the project lies in a deeply nested folder.
Building from a short path (e.g. a copy in `C:\pp`) avoids this.

## Features

- **Search**: the search field in the sidebar only searches - what it searches depends on the current view: Discover = the whole Apple podcast
  directory, Shows = the subscribed shows, Latest episodes / Up next / Saved / Downloads / Recommendations = the episodes of that view, show page = the
  episodes of that show. The placeholder names the searched area. The filters of the view still apply. The button in the search field chooses the searched fields: podcast names,
  episode titles and podcast descriptions (all three by default, at least one stays selected)
- **Add feed**: "Add feed…" in the sidebar (above "Import OPML…") subscribes to a podcast by its feed URL - also when Discover is switched off
- **Discover**: top charts (per country and category, up to 200) and search in the Apple directory and/or Podcast Index (settings, tab
  "Podcasts", default both: the lists are merged alternately, the same podcast appears once; Podcast Index adds its trending podcasts of
  the country's language and searches podcast names and publishers). The charts also offer "All countries": Apple has no charts across
  countries, so the charts of several large countries are merged (with a language filter: the countries of that language), Podcast Index
  gives its worldwide trends (optionally of one language). The Podcast Index key is written into the build from the repository
  secrets `PODCASTINDEX_API_KEY` / `PODCASTINDEX_API_SECRET` (`src/pikey.json`, not in the repository; for development the environment variables of
  the same names). For a search the country can be
  "All countries" (default): Apple has no list across all countries, so the search asks several large storefronts and merges the results.
  Results can be filtered (category, hide subscribed) and sorted; subscribed podcasts are marked with a check mark. Right click on a podcast: subscribe / unsubscribe,
  information, or "do not suggest again" (the list of hidden podcasts can be reset in the settings). The whole view can be switched off in the settings
- **Malformed feeds**: simple XML defects are corrected automatically so that such podcasts can still be subscribed - unescaped HTML or `<`
  in titles/descriptions (would otherwise hide episodes), stray `<?` (e.g. `<?php`), an XML declaration without `?>`, junk before or after the
  document, unclosed CDATA sections, attributes with missing or unbalanced quotes, stray `<`/`<!`, stray or missing closing tags (the tags
  are balanced), cut-off feeds (closed after the last complete episode); if the parser silently loses episodes the repaired version is used.
  The same repair applies to subscribing, updating, previews and the OPML import (whose list of failed podcasts names the reason).
  Named HTML entities such as `&uuml;` are decoded, and the character encoding is detected (BOM, UTF-16, Content-Type header,
  XML declaration; Latin-1 / Windows-1252 feeds are no longer read as UTF-8) (see "Repair of malformed feeds" in `src/feedworker.js`)
- **Unreachable feeds**: every update is recorded. If the last update failed, a warning sign (color of the scheme) appears at the top left of the
  tile; its tooltip names the last successful update. The info window shows the last successful update and the failed attempts since then.
  A podcast counts as permanently unreachable after at least 3 failures in a row over 3 days with "gone" errors (HTTP 404/410, unknown domain,
  no podcast feed) or over 30 days with any errors; it is then skipped at startup, tried at most once a day, and its info window offers
  "Try again" and "Search the directory for a new address". Feeds that moved for good (redirect 301/308 or `<itunes:new-feed-url>`) are
  followed and their new address is stored
- **Notifications** (system notifications, each kind can be switched off in the settings, tab "Notifications"): new episodes after an update
  (collected into one notification; a podcast can be excluded in its info window; only episodes of the last 7 days), finished downloads
  and the start of the next episode from "Up next" (both only while CastSpace is in the background). A click opens the matching place
- **Unsubscribe**: also from the info window (bottom left); the app asks first (with "Don't ask again"; can be switched in the settings)
- **Now Playing** (top of the sidebar): the episode that is playing - cover, date and length, title, podcast, play/pause, add to a
  playlist, people, description, chapters and transcript (it follows the playback inside its own box) - and below it **Up Next**:
  the episodes played afterwards, either the playlist that was started (named, with a link) or an own selection (episode menu: "Add to
  Up Next"); entries can be moved (drag and drop, or up, down, to the top through their menu) or removed, an own selection can be saved as a playlist, and the
  list can be cleared. The search field searches Up Next. (Up Next replaces the former view of the same name; the player button opens
  Now Playing.)
- **Playlists**: own view with all playlists (picture: the cover of the podcast, or with several podcasts their covers side by side like
  a folder on Android - up to 16, with more than 16 the first 15 and "…"; number of episodes, length; right click: play, rename,
  delete) and one view per playlist (play, rename, delete with confirmation, episodes moved by drag and drop or up/down/to the top and removed
  through their menu). Episodes are added through their menu or the details ("Add to playlist…": an existing playlist or a new one with the episode).
  Playing a playlist puts its other episodes at the top of Up Next (what was there follows); starting an episode in the view of a playlist
  puts the episodes after it at the top of Up Next. Tables `playlists` (`uid` across devices) / `playlist_items`; synchronised across
  devices (newest version of a playlist wins, deletions in `playlist_gone`).
- **Help**: question mark next to the gear, macOS menu "Help" (Cmd+?) and F1 - topics on the left, text on the right, in all languages
  of the UI (`renderer/help.js`).
- **Library**: shows, latest episodes, playlists, saved, downloaded. "Latest episodes" shows the episodes published within the period chosen in the
  settings (since the last update, 24 h, 48 h, 7 days (default), 14 days, last month, unlimited); "since the last update" means published after the
  full update before the most recent one, i.e. the episodes the most recent update brought
- **History**: the episodes heard, most recently heard first ("Heard: today, 14:05"), including episodes heard on other devices (the
  synchronisation passes on the time of listening). An episode can be removed from the history (it comes back when it is heard again),
  "Clear history" hides everything heard so far; positions and "played" stay. Can be switched off (settings, tab "Interface"; on by default)
- **Year in Review** (15 December to 15 January, in January for the year before; only with statistics on): an entry in the sidebar and
  in the macOS menu "View" with the listening time of the year (compared with the year before), episodes and podcasts heard, days with
  podcasts, the longest run of days in a row, new subscriptions, the podcast of the year and the top 5, the year by months and weekdays,
  the record day, the categories, the episode heard longest and the first episode of the year. "Hide review" hides it for that year; the
  settings (tab "Interface") show it again. Computed in the main process from `listen_log` (`stats:review`)
- **Covers**: without a cover image a placeholder appears - the gradient of the color scheme with the logo of the app icon in white
- **Recommendations**: personal sections, each a scrolling row of episode cards (every episode appears only once; empty sections are hidden;
  logic in `src/home.js`): continue listening, up next, next episode of podcasts heard in order, new from your favorites (most listened in the
  last 30 days), not heard in a while, "because you like <category>" (other podcasts of your most listened categories), "new in <language>"
  (only with subscriptions in several languages, for languages with at least 5 podcasts, ranked by your listening habits), available offline,
  for a short break (< 20 min), for the long haul (> 1 hour); without a listening history "new in your subscriptions".
  Also podcasts from outside the subscriptions (after the first two sections, loaded separately): "popular in <category>" for the two
  categories you listen to most and "popular podcasts", from the charts of the Apple directory of your country, without subscribed podcasts
  and the ones you excluded (right click: subscribe / do not suggest again). The view and the outside recommendations can be switched off
  (settings, tab "Interface", next to the view "Discover").
- **Color schemes** (settings, tab "Interface"): petrol (the colors of the app icon, default), red, orange, green, blue, violet, pink
  and gray - each based on two colors (e.g. #003333 / #006666 for petrol) that form the gradient of the cover placeholders (with the logo of
  the app icon), the playlist covers and the header of the review of the year; buttons, links and marks take a readable shade of them.
  The app icon (`renderer/icon.svg`, PNGs in `build/` generated by `npm run icon`) is the same in every scheme.
- **Pull to refresh**: at the top of a view, pull further down (touchpad, mouse wheel or touch screen) - updates all podcasts, on a show
  page that show, in "Discover" the list.
- **Chapters**: from the feed (Podlove `<psc:chapters>`), the chapter file of `<podcast:chapters>` (Podcasting 2.0) or the chapter marks
  (ID3 CHAP) of MP3 files (read from the downloaded file or the first bytes on the server). The player shows the current chapter after the
  podcast name and marks the chapters on the progress slider; the chapter list (button in the player or in the episode details) jumps to
  a chapter.
- **Transcripts** (`<podcast:transcript>`: JSON, WebVTT, SRT, HTML, text): shown in the side panel, follow the playback (current section
  marked and kept in view), searchable, a click plays from there; word-by-word files are joined into readable sections. Chapter and
  transcript files are loaded only when needed and kept for 30 days (`src/extras.js`).
- **People** (`<podcast:person>`): hosts on the show page, hosts and guests in the episode details; a click opens the person with their
  podcasts and the episodes in which they appear. People, transcripts and chapters are read also if a feed binds the Podcasting 2.0 /
  Podlove namespace to another prefix. (Apple Podcasts shows its own, automatically created transcripts and the people entered in Apple
  Podcasts Connect - neither is part of the feed, so other apps cannot show them.)
- **Start view**: settings, tab "Interface" - the view shown when CastSpace starts (default "Shows"; without subscriptions "Discover").
  Start times are written to `startup-times.json` in the data folder (for finding slow starts).
- **Update notice**: looks for a newer release on GitHub (after the start and once a day, can be switched off; "Check now" in the
  settings, tab "Other") and shows a link to the release page at the bottom of the sidebar. Nothing is downloaded or installed. Needs
  release information that can be read without signing in (a public repository).
- **Top bar**: once a view is scrolled, a translucent, blurred bar (light or dark) shows the title of the view; the gear for the settings
  sits in it.
- **Player**: configurable skip buttons (5-120 s), speed 0.25-2x (capsule button of fixed size, as high as the other player buttons), sleep timer (including "end of episode"), volume, media keys,
  playback position stored per episode, output device selectable (button in the player and settings, tab "Other"; remembered per device,
  used again when it is connected again). Playing on after a pause: a streamed episode is loaded anew from its feed address after a pause of more than 2 minutes
  (tracking redirects often lead to addresses that expire, and servers close idle connections), and every start is watched - if the
  playback does not get going within 7 seconds, the source is loaded again at the same position (or the position a jump was going to);
  a click on the episode title in the player opens its information, a click on the podcast name
  opens its show page. Video podcasts are shown large, small (floating) or full screen; opening a view while the video is large switches
  it to the small window, which can be moved by its title bar and resized at its edges and corners (its place is remembered)
- **Downloads** for offline listening (own folder, 1-5 parallel downloads), optionally automatic for new episodes of a show.
  Every podcast gets its own sub folder named after it (characters that are not allowed in folder names are replaced by a space or removed);
  the "Downloads" view (running downloads first, then the downloaded episodes) can be filtered by podcast, language, category and played/unplayed (the last one only if both kinds exist) and sorted (default: newest download first).
  With the setting "delete after playing" a download is removed when the episode is played to the end, or counts as played (at least 90 % played and less than 90 seconds left), or is marked as played; episodes marked "Keep permanently" in their menu (shown with a pin) and episodes that were already played when they were downloaded are kept.
  **Download rules** (settings, tab "Downloads"; `applyDlRules` in `src/main.js`): delete played downloads never, right after playing or
  1-30 days after playing; keep only the newest N downloads per podcast (the info window of a podcast can set its own number, column
  `shows.dl_keep_n`); storage limit in GB (above it played downloads are deleted, the longest played first; if that is not enough,
  automatic downloads wait). Saved episodes, episodes marked "Keep permanently", episodes in "Up Next" and the episode in the player are
  never deleted by the number per podcast or the limit. Automatic downloads can be limited to Wi-Fi/LAN (mobile data, tethering and
  connections marked as metered in the system are detected in `src/netkind.js`) and to a time window; waiting episodes are kept in
  `dl-pending.json` and load as soon as it is allowed (checked every minute)
- **Show overview**: filter by language, category, publisher (several at once, including "Not specified" for podcasts without a
  publisher), last update and unplayed episodes; on a show page a click on the publisher or the category opens the overview filtered by it; sort by name or last update (default: name A-Z); right click on a show to refresh it,
  play/download its latest episode, edit its information (changes survive feed updates and can be reset to the feed values) or unsubscribe
- **Synchronisation across devices** without an own server (settings, tab "Sync"): through a folder that a sync service keeps the same
  on all devices - choose the same folder on every device. iCloud Drive, OneDrive, Dropbox, Google Drive and Nextcloud, ownCloud and
  services based on them (e.g. sciebo) are offered directly when they are found (their folders, configuration files of their desktop
  clients and ~/Library/CloudStorage on macOS are looked at); any other folder works too (e.g. Syncthing). Synchronised: subscriptions,
  playback position, played, saved, "Up next", playlists and the per-podcast settings (download automatically, notifications); with the option
  "Sync settings" also the program settings (language, appearance, skip distances, updates, notifications, ...) - not the ones that
  belong to a device (download folder, parallel downloads, sync folder). Downloads stay on each device. Every device writes only its own file (`CastSpace Sync/<device id>.json.gz`) and reads the others; per value the newest change
  wins (time stamps set by database triggers). Podcasts subscribed elsewhere are loaded, episodes not known yet are fetched by updating
  their podcast. The own file is written 10 s after a change (while playing at most every 2 minutes) and when quitting; the other files
  are read when the folder reports a change and every minute. iCloud files that are only in the cloud are requested (macOS).
- **Synchronisation through WordPress** (settings, tab "Sync", next to the folder; since 2.2.0): the plugin "CastSpace Sync for
  WordPress" (`wordpress/castspace-sync`, attached to every release as `castspace-sync.zip`) turns an own WordPress website into the sync
  server. Each WordPress user has their own synchronisation; the plugin's page (Settings → Synchronisation) sets the sync password, lists
  the registered devices (remove = the device has to be registered again), the address, the interval (1-60 minutes, to lower the load of
  the server), the largest data per device and who may synchronise (roles and/or single users). In the app: address, user name and sync
  password -> the app shows a registration code that is entered in WordPress; only then does the device get access. End-to-end encrypted:
  from the password the app (and the plugin's page, in the browser) derive with PBKDF2 (600,000 rounds) a key that proves the password
  (WordPress stores only a hash of it) and a key that encrypts the sync file with AES-256-GCM, which never leaves the devices. Every
  device has an Ed25519 key pair and signs every request (time stamps strictly increasing, no replay). A new password in WordPress
  deletes the stored data; every device asks for the new password and sends its data again. The keys of the device are stored with the
  key store of the system (safeStorage), the password itself not at all. Runs in the update process as a second instance of `src/sync.js`
  with the storage of `src/wpsync.js`. Plugin languages: the same as the app (`languages/*.po/.mo`).
- **Sync with podcast apps (gpodder protocol)** (settings, tab "Sync"): subscriptions and playback positions with apps on other
  devices such as AntennaPod (Android) - through a Nextcloud with the app "GPodder Sync" or gpodder.net / a compatible server (e.g.
  oPodSync). Runs in the update process (`src/gpodder.js`): every 15 minutes, 2 minutes after a change, after a full update and on request.
  The first synchronisation joins both subscription lists; afterwards subscribing/unsubscribing and positions (newest wins; an episode
  played to the end counts as played) go both ways. The password is stored encrypted with the key store of the system (safeStorage).
- **Statistics**: listening time, episodes/podcasts heard, top 5 podcasts and categories for several periods (can be switched off; the
  Year in Review is made from them)
- **OPML import/export**: both open a selection dialog with the option "All" (checked at the start) and lists of languages and categories.
  The import also lists the new podcasts in a collapsible list, each with its own checkbox (a podcast excluded by the language/category
  selection is shown dimmed), and the filters of languages and categories sit inside that list below the podcasts; only the checked ones
  are imported.
  The import first analyses the file (every feed is downloaded once to learn its language and categories) and never adds a podcast that is
  already subscribed (also not duplicates inside the file or the same podcast under another URL); only http(s) addresses are accepted.
  Feeds that fail during the analysis get a second attempt; the ones that still fail are listed by name in a collapsible list.
  A "check again" link next to that list tries them once more (a single attempt per click) (e.g. after the connection or the server is back) and updates the lists and numbers.
  While the import is running in the background, a hint with the progress is shown in the sidebar
- **macOS menu bar**: own menu in the language of the UI (CastSpace, File, Edit, View, Playback, Window, Help) with shortcuts:
  Cmd+, settings, Cmd+N add feed, Cmd+R refresh all, Cmd+1...9 views (the views that are switched on), Cmd+F search, Cmd+Left/Right skip, Cmd+? help.
  On Windows and Linux (no menu bar) the same shortcuts work with Ctrl (plus F5 = refresh all, F1 = help)
- **Operating system integration**: macOS - closing the window only hides it (playback goes on, the Dock icon brings it back), Dock menu
  with play/pause and skipping, dark mode support declared in the app package. Windows - app id for taskbar/shortcuts/media overlay,
  buttons skip back / play-pause / skip forward in the taskbar preview. Linux - menu categories Audio/Player and search keywords.
  All - download progress on the taskbar button / Dock icon / launcher; the computer does not go to sleep while playing or downloading
- **Unreadable feeds**: if a feed arrives but cannot be read, the "Add feed" window offers to save it to a file for analysis
- **Settings** (gear at the top right), in four tabs: Interface (language, appearance system/light/dark, button color, the views
  "Recommendations", "Discover" and "History" on/off, the Year in Review in its season, start view), Podcasts (update interval, period of "Latest episodes", update at startup, ask before unsubscribing,
  Discover on/off, reset of hidden podcasts), Downloads (folder, parallel downloads, download rules), Other (skip distances, statistics)

## Performance with many podcasts

- Lists and the show grid are **virtualised**: only visible rows exist in the DOM.
- **Snippets** of the episode descriptions are only cut between words; a shortened text ends with " […]" (stored snippets at most
  800 characters - since 2.1.0, before 240 -, the rows fit them to two lines of their current width, so a wide window shows more text;
  `fitSnippet` in `renderer/app.js`). Snippets stored shorter by earlier versions are made again from the descriptions once, by the
  clean-up process.
- The pages use the **whole width** of the window (no upper limit since 2.1.0): on large screens more covers fit in a row.
- Episodes are loaded **page by page** from SQLite (indexes, `LIMIT/OFFSET`), never completely.
- The **clean-up at the start** (leftover partial downloads, old chapter/transcript files, unused preview shows) runs in its own
  process (`src/cleaner.js`, Electron utility process) 5 seconds after the first view is on screen; the update at startup begins 2
  seconds after it, the synchronisation 3 seconds after it. The start times, including the end of the clean-up (and on macOS whether the
  Intel version runs translated by Rosetta), are written to `startup-times.json`; slow requests, times the main process was blocked and
  long tasks of the UI to `perf-log.json` (both in the data folder).
- **Several processes, one database**: the main process, the update process (feeds, synchronisation) and the clean-up process each have
  their own connection (WAL). Reading never waits, but a write waits while another process writes - and the main process stands still
  meanwhile. So the other processes only write in small portions with a pause in between: the synchronisation compares first and then
  writes only the changes, 300 at a time (each update only applies if the value here is still older); the clean-up deletes preview shows
  300 episodes at a time. Opening the database writes nothing unless a migration is needed.
- **macOS**: the app is built as one universal app (Apple silicon and Intel); the Intel build on a Mac with Apple silicon used to run
  translated by Rosetta, which slowed down every start. If it still happens (an old installation), the app says so.
- After **data changes** the views are not built anew: episode lists update in place (only changed rows, scroll position kept), the
  rest of a view through its own function; the main process names what changed (`dataChanged(kind)`).
- Updating and subscribing run in a separate **update process** (`src/updater.js`, an Electron utility process next to the main
  process, with its own database connection): downloading, reading and writing feeds never block the program.
- Feeds are parsed in a **worker thread** (main process) or in the update process, with 6 parallel requests and `If-None-Match`/`If-Modified-Since`; writes happen in one transaction.
  A feed whose text has not changed since the last update (fingerprint `feed_hash`) is neither parsed nor written again - most servers
  do not answer conditional requests, so without this every update rewrote every feed. The update at startup begins 2 seconds after start.
- Covers are resized once to 480 px and cached on disk (`castspace-art://`), with lazy loading. The main process only downloads them;
  decoding and resizing happen in a Web Worker of the UI (`renderer/artworker.js`), so many new covers never block the program.
  Covers that cannot be loaded are not requested again for an hour.
- Queries that can take longer in large libraries run in a worker thread with its own read-only database connection
  (`src/queryworker.js`): the sections of "Recommendations" (about 40 ms with 300,000 episodes), the search in "Shows" and all episode
  lists with a search text. The program keeps responding while typing a search.
- Local downloads are streamed with range support (seeking without loading).

## Data

Stored in the program's user data folder: `castspace.db`, `settings.json`, `Downloads/`, `ArtCache/`.
Inside `Downloads/` (or the chosen download folder) the episodes are stored as `<podcast name>/<episode id>.<extension>`.
"Downloads -> Open folder" shows the downloads.

## Structure

```
src/main.js        main process: window, IPC, downloads, statistics, OPML, protocols; hands out update jobs
src/updater.js     update process: updates/subscribes podcasts (separate process)
src/cleaner.js     clean-up process at the start (partial downloads, cache, preview shows)
src/netkind.js     kind of the internet connection (Wi-Fi/LAN or metered) for the download rules
src/podcastindex.js client of the Podcast Index directory (signed requests, search, trending)
src/extras.js      chapters and transcripts: loading (with cache), reading (JSON, ID3, WebVTT, SRT, HTML)
src/gpodder.js     synchronisation with podcast apps via the gpodder protocol (Nextcloud GPodder Sync, gpodder.net)
src/sync.js        synchronisation across devices through a shared folder or WordPress (runs in the update process)
src/wpsync.js      storage, keys and registration of the synchronisation through WordPress (plugin, see wordpress/)
src/feeds.js       loading and storing feeds (network, encoding, database, duplicates, moved/unreachable feeds)
src/feedparse.js   reading and repairing feeds and OPML files
src/db.js          SQLite schema and queries (node:sqlite)
src/home.js        sections of the 'Recommendations' view (run in src/queryworker.js)
src/queryworker.js worker thread for read-only queries (Recommendations, searches)
src/feedworker.js  worker thread of the main process for feedparse.js
src/preload.js     narrow, secured API for the UI
renderer/          UI (index.html, styles.css, app.js, i18n-a.js/i18n-b.js = translations, artworker.js = cover resizing)
tools/make-icon.js generates the icon
wordpress/castspace-sync/  WordPress plugin "CastSpace Sync for WordPress" (PHP, REST interface, settings page, translations)
```

## Conventions

All code comments are written in English and are kept up to date and extended with every change.
All corners use the same radius (`--radius` in styles.css); only round elements and entries inside menus deviate.
For testing, the environment variable `CASTSPACE_DATA=<folder>` keeps all data in a separate folder, and
`CASTSPACE_SHOT=<file.png>` saves a screenshot after startup and quits, and `CASTSPACE_MAC_MENU=1` builds the macOS menu on other systems.
