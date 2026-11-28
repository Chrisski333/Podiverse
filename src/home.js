'use strict';
// 'Recommendations' view: builds the personal sections of the start page from the library and the listening history (table listen_log).
// Every episode appears in at most one section (the sections are filled in the order below, each one skips episodes already shown),
// empty sections are left out. Order:
//   continue    started, unfinished episodes
//   queue       the next episodes of the queue ('Up next')
//   series      next episode in a podcast heard in order: the one after the episode heard last (by episode number, otherwise by date)
//   favorites   new episodes of the podcasts listened to most in the last 30 days (without the podcasts of 'series')
//   forgotten   new episodes of podcasts that were listened to before but not in the last 30 days
//   category    one section per most listened category (up to 3, listening of the last 90 days): new episodes of the other subscribed
//               podcasts in that category (the favorites are left out - the section is meant to point to more of the same kind)
//   language    one section per language - only if the subscriptions span several languages and only for languages with at least
//               MIN_LANG_SHOWS podcasts: the newest episodes in that language, ranked by the listening habits (podcast, categories, age);
//               like the categories without the favorites
//   offline     downloaded, unplayed episodes
//   short       unplayed episodes under 20 minutes
//   long        unplayed episodes over an hour (walks, train rides)
//   newSubs     only without a listening history (no favorites yet): the newest episodes of all subscriptions
// q / fields: search of the view (see searchCond in db.js); every section then only contains matching episodes.
const { LIGHT, searchCond } = require('./db');

const ROW = 12;              // episodes per section
const PER_SHOW = 2;          // at most this many episodes of one podcast per section (except continue, queue, offline)
const MIN_LANG_SHOWS = 5;    // a language gets its own section only with at least this many subscribed podcasts
const D = 864e5;
const SHORT = 20 * 60, LONG = 60 * 60;   // seconds
const EP = `SELECT ${LIGHT}, e.season, e.episode_no, e.last_played FROM episodes e JOIN shows s ON s.id = e.show_id`;
// Unplayed and not started (started ones are in 'continue')
const FRESH = 's.subscribed = 1 AND e.played = 0 AND e.position <= 5';
// Local day 'YYYY-MM-DD' as in listen_log
const dayStr = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
const catsOf = (s) => { try { const a = JSON.parse(s.cats || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };

function build(db, { q, fields } = {}) {
  const now = Date.now();
  const sq = searchCond(q, fields);
  const sw = sq ? ' AND ' + sq.sql : '', sp = sq ? sq.params : [];
  const all = (sql, ...p) => db.prepare(sql).all(...p, ...sp);
  const used = new Set(), sections = [];
  // Takes up to n episodes that were not shown yet; perShow limits the episodes of one podcast
  const take = (rows, perShow = 0, n = ROW) => {
    const out = [], count = new Map();
    for (const r of rows) {
      if (used.has(r.id)) continue;
      if (perShow && (count.get(r.show_id) || 0) >= perShow) continue;
      used.add(r.id); count.set(r.show_id, (count.get(r.show_id) || 0) + 1); out.push(r);
      if (out.length >= n) break;
    }
    return out;
  };
  const add = (key, items, extra) => { if (items.length) sections.push({ key, items, ...extra }); };

  add('continue', take(all(`${EP} WHERE e.position > 5 AND e.played = 0${sw} ORDER BY e.last_played DESC LIMIT 50`)));
  add('queue', take(all(`${EP} JOIN queue qu ON qu.episode_id = e.id WHERE 1${sw} ORDER BY qu.ord LIMIT 40`)));

  // Listening affinity per podcast: seconds of the last 90 days, the last 30 days count double (aff);
  // recent = seconds of the last 30 days only (for the favorites)
  const aff = new Map(), recent = new Map();
  const d30 = dayStr(new Date(now - 30 * D));
  for (const r of db.prepare('SELECT show_id, day, SUM(seconds) AS s FROM listen_log WHERE day >= ? GROUP BY show_id, day').all(dayStr(new Date(now - 90 * D)))) {
    aff.set(r.show_id, (aff.get(r.show_id) || 0) + r.s * (r.day >= d30 ? 2 : 1));
    if (r.day >= d30) recent.set(r.show_id, (recent.get(r.show_id) || 0) + r.s);
  }
  const subs = db.prepare('SELECT id, language, cats FROM shows WHERE subscribed = 1').all();
  const subIds = new Set(subs.map((s) => s.id));
  for (const m of [aff, recent]) for (const id of m.keys()) if (!subIds.has(id)) m.delete(id);

  // Time of the last listening per subscribed podcast - one query over the index idx_ep_heard (instead of one per episode)
  const heard = new Map(db.prepare(`SELECT e.show_id, MAX(e.last_played) AS lp FROM episodes e JOIN shows s ON s.id = e.show_id
    WHERE s.subscribed = 1 AND e.last_played IS NOT NULL GROUP BY e.show_id`).all().map((r) => [r.show_id, r.lp]));
  // Next episode in podcasts heard in order: the episode heard last per podcast (last 60 days); if it was finished, the following one
  const lastOf = db.prepare('SELECT show_id, id, played, season, episode_no, pub_date FROM episodes WHERE show_id = ? AND last_played = ? LIMIT 1');
  const last = [...heard].filter(([, lp]) => lp >= now - 60 * D).sort((a, b) => b[1] - a[1]).slice(0, 30).map(([id, lp]) => lastOf.get(id, lp)).filter(Boolean);
  const series = [], seriesShows = new Set();
  for (const l of last) {
    if (!l.played) continue; // still in progress: it is in 'continue'
    const next = l.episode_no
      ? all(`${EP} WHERE e.show_id = ? AND ${FRESH} AND e.episode_no IS NOT NULL AND (COALESCE(e.season, 0) > ? OR (COALESCE(e.season, 0) = ? AND e.episode_no > ?))${sw}
          ORDER BY COALESCE(e.season, 0), e.episode_no LIMIT 1`, l.show_id, l.season || 0, l.season || 0, l.episode_no)
      : all(`${EP} WHERE e.show_id = ? AND ${FRESH} AND e.pub_date > ?${sw} ORDER BY e.pub_date ASC LIMIT 1`, l.show_id, l.pub_date);
    series.push(...next);
    if (next.length) seriesShows.add(l.show_id);
  }
  add('series', take(series, 1));

  // Favorites: the podcasts with the most listening in the last 30 days (at least 5 minutes), their new episodes of the last 30 days.
  // Podcasts heard in order (series) are left out: there the next episode matters, not the newest.
  const favs = [...recent].filter(([id, s]) => s >= 300 && !seriesShows.has(id)).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([id]) => id);
  if (favs.length) add('favorites', take(all(`${EP} WHERE ${FRESH} AND e.pub_date >= ? AND e.show_id IN (${favs.map(() => '?').join(',')})${sw}
    ORDER BY e.pub_date DESC LIMIT 200`, now - 30 * D, ...favs), PER_SHOW));

  // Podcasts listened to before, but not in the last 30 days, that have new episodes (the newest one each)
  const longAgo = [...heard].filter(([, lp]) => lp < now - 30 * D).map(([id]) => id);
  if (longAgo.length) add('forgotten', take(all(`${EP} WHERE ${FRESH} AND e.pub_date >= ? AND e.show_id IN (${longAgo.map(() => '?').join(',')})${sw}
    ORDER BY e.pub_date DESC LIMIT 200`, now - 30 * D, ...longAgo), 1));

  // Most listened categories (at least 30 minutes): new episodes of the last 30 days in each of the top 3
  const catAff = new Map();
  for (const s of subs) { const a = aff.get(s.id); if (a) for (const c of catsOf(s)) catAff.set(c, (catAff.get(c) || 0) + a); }
  const topCats = [...catAff].filter(([, s]) => s >= 1800).sort((a, b) => b[1] - a[1]).slice(0, 3);
  const skip = new Set([...favs, ...seriesShows]);
  for (const [cat] of topCats) {
    const rows = all(`${EP} WHERE ${FRESH} AND e.pub_date >= ? AND EXISTS (SELECT 1 FROM json_each(s.cats) WHERE value = ?)${sw}
      ORDER BY e.pub_date DESC LIMIT 200`, now - 30 * D, cat);
    add('category', take(rows.filter((r) => !skip.has(r.show_id)), PER_SHOW), { cat });
  }

  // Languages: only with subscriptions in several languages, a section per language with at least MIN_LANG_SHOWS podcasts.
  // Ranking of the episodes of the last 14 days: affinity of the podcast (0..2) + affinity of its categories (0..1) + freshness (0..1)
  const byLang = new Map();
  for (const s of subs) if (s.language) byLang.set(s.language, (byLang.get(s.language) || 0) + 1);
  if (byLang.size >= 2) {
    const maxAff = Math.max(1, ...aff.values()), maxCat = Math.max(1, ...catAff.values());
    const catsById = new Map(subs.map((s) => [s.id, catsOf(s)]));
    const langs = [...byLang].filter(([, n]) => n >= MIN_LANG_SHOWS).sort((a, b) => b[1] - a[1]);
    for (const [lang] of langs) {
      const rows = all(`${EP} WHERE ${FRESH} AND e.pub_date >= ? AND s.language = ?${sw} ORDER BY e.pub_date DESC LIMIT 300`, now - 14 * D, lang);
      const score = (r) => 2 * (aff.get(r.show_id) || 0) / maxAff
        + Math.max(0, ...catsById.get(r.show_id).map((c) => catAff.get(c) || 0)) / maxCat
        + Math.max(0, 1 - (now - r.pub_date) / (14 * D));
      add('language', take(rows.filter((r) => !skip.has(r.show_id)).map((r) => [score(r), r]).sort((a, b) => b[0] - a[0]).map(([, r]) => r), PER_SHOW), { lang });
    }
  }

  add('offline', take(all(`${EP} WHERE e.dl_state = 'done' AND e.played = 0${sw} ORDER BY e.dl_at DESC LIMIT 100`)));
  add('short', take(all(`${EP} WHERE ${FRESH} AND e.duration BETWEEN 60 AND ? AND e.pub_date >= ?${sw} ORDER BY e.pub_date DESC LIMIT 200`, SHORT, now - 90 * D), PER_SHOW));
  add('long', take(all(`${EP} WHERE ${FRESH} AND e.duration >= ? AND e.pub_date >= ?${sw} ORDER BY e.pub_date DESC LIMIT 200`, LONG, now - 90 * D), PER_SHOW));

  // Without a listening history: the newest episodes of all subscriptions as a start
  if (!favs.length) add('newSubs', take(all(`${EP} WHERE ${FRESH}${sw} ORDER BY e.pub_date DESC LIMIT 200`), PER_SHOW));
  return sections;
}

module.exports = { build };
