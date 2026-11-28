'use strict';
// Chapters and transcripts of episodes (Podcasting 2.0 / Podlove / ID3), loaded when needed and read into a uniform form. Runs in the main
// process (only network waits and short parsing; the results are kept in the table ext_cache so that every file is loaded only once).
//
// Chapters [{ start, title, url, img }] (start in seconds, sorted), from the first source that has some:
//   1. <psc:chapters> inside the feed (Podlove Simple Chapters, column chapters_inline)
//   2. the chapter file of <podcast:chapters> (JSON: { chapters: [{ startTime, title, url, img, toc }] }; entries with toc = false are
//      only meant for the display of pictures and are left out)
//   3. the chapter marks (CHAP frames) of the ID3 tag at the start of an MP3 file - many podcast tools (Podlove, Auphonic, Hindenburg, ...)
//      write them; read from the downloaded file or the first bytes of the file on the server
// Transcript { timed, segments: [{ start, end, speaker, text }] } (start/end in seconds; timed = false: only text without times), from
// the transcript files of <podcast:transcript>, by preference JSON, WebVTT, SRT, HTML, plain text. Very short pieces (word by word, as in
// many JSON and VTT files) are joined into readable sections: until the end of a sentence, a change of speaker or about 30 seconds.
const fs = require('fs');

const MAX_FILE = 15 * 1024 * 1024; // larger chapter/transcript files are not loaded
const MAX_ID3 = 4 * 1024 * 1024; // only ID3 tags up to this size are read (they may contain large pictures)
const CACHE_DAYS = 30;

// ctx = { db: () => database, fetch(url, opts) (net.fetch of Electron), userAgent }
function create(ctx) {
  const db = () => ctx.db();
  const headers = { 'User-Agent': ctx.userAgent };

  /* ---------- Cache ---------- */
  const cacheGet = (key) => {
    const r = db().prepare('SELECT data, fetched_at FROM ext_cache WHERE url=?').get(key);
    if (!r || Date.now() - r.fetched_at > CACHE_DAYS * 864e5) return undefined;
    try { return JSON.parse(r.data); } catch { return undefined; }
  };
  const cacheSet = (key, v) => db().prepare('INSERT OR REPLACE INTO ext_cache(url, data, fetched_at) VALUES(?,?,?)').run(key, JSON.stringify(v), Date.now());
  // Loads a key once: concurrent requests for the same file wait for the same download
  const inflight = new Map();
  function cached(key, load) {
    const c = cacheGet(key); if (c !== undefined) return Promise.resolve(c);
    if (inflight.has(key)) return inflight.get(key);
    const p = load().then((v) => { cacheSet(key, v); return v; }).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }
  // Text of a web address (at most MAX_FILE)
  async function getText(url) {
    const res = await ctx.fetch(url, { headers });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const len = Number(res.headers.get('content-length')) || 0;
    if (len > MAX_FILE) throw new Error('File too large');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_FILE) throw new Error('File too large');
    return buf.toString('utf8').replace(/^﻿/, '');
  }
  // The first 'max' bytes of a file on the server (Range request; if the server ignores it, the download is stopped after max bytes)
  async function getHead(url, need) {
    const res = await ctx.fetch(url, { headers: { ...headers, Range: 'bytes=0-' + (need - 1) } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const reader = res.body.getReader(); const parts = []; let n = 0;
    while (n < need) { const { done, value } = await reader.read(); if (done) break; parts.push(value); n += value.length; }
    try { await reader.cancel(); } catch { /* already finished */ }
    return Buffer.concat(parts.map((p) => Buffer.from(p))).subarray(0, need);
  }

  /* ---------- Chapters ---------- */
  const fixChapters = (list) => list.filter((c) => Number.isFinite(c.start) && c.start >= 0)
    .map((c) => ({ start: c.start, title: String(c.title || '').slice(0, 300), url: /^https?:\/\//i.test(c.url || '') ? c.url : null, img: /^https?:\/\//i.test(c.img || '') ? c.img : null }))
    .sort((a, b) => a.start - b.start).slice(0, 500);
  function readChapterJson(text) {
    const j = JSON.parse(text);
    return fixChapters((Array.isArray(j.chapters) ? j.chapters : []).filter((c) => c && c.toc !== false)
      .map((c) => ({ start: Number(c.startTime), title: c.title, url: c.url, img: c.img })));
  }
  // ID3v2 tag: CHAP frames with their title (TIT2) and link (WXXX)
  function readId3Chapters(buf) {
    if (buf.length < 10 || buf.toString('latin1', 0, 3) !== 'ID3') return [];
    const ver = buf[3], flags = buf[5];
    const syncsafe = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
    const end = Math.min(buf.length, 10 + syncsafe(buf, 6));
    let pos = 10;
    if (flags & 0x40) pos += ver === 4 ? syncsafe(buf, 10) : buf.readUInt32BE(10) + 4; // extended header
    const frameSize = (o) => (ver === 4 ? syncsafe(buf, o) : buf.readUInt32BE(o));
    const text = (b) => {
      const enc = b[0], body = b.subarray(1);
      const s = enc === 1 ? new TextDecoder(body[0] === 0xfe ? 'utf-16be' : 'utf-16le').decode(body) : enc === 2 ? new TextDecoder('utf-16be').decode(body)
        : enc === 3 ? body.toString('utf8') : body.toString('latin1');
      return s.replace(/^﻿/, '').replace(/\0+$/, '').split('\0')[0].trim();
    };
    // frames of a region: [{ id, data }]
    const frames = (from, to) => {
      const out = [];
      while (from + 10 <= to) {
        const id = buf.toString('latin1', from, from + 4);
        if (!/^[A-Z0-9]{4}$/.test(id)) break;
        const size = frameSize(from + 4);
        if (size <= 0 || from + 10 + size > to) break;
        out.push({ id, data: buf.subarray(from + 10, from + 10 + size) });
        from += 10 + size;
      }
      return out;
    };
    const chapters = [];
    for (const f of frames(pos, end)) {
      if (f.id !== 'CHAP') continue;
      const z = f.data.indexOf(0); if (z < 0 || z + 17 > f.data.length) continue;
      const start = f.data.readUInt32BE(z + 1) / 1000;
      const ch = { start, title: '', url: null, img: null };
      // the sub frames lie behind element id and 16 bytes of times/offsets
      const subStart = f.data.byteOffset - buf.byteOffset + z + 17;
      for (const sf of frames(subStart, subStart + f.data.length - z - 17)) {
        if (sf.id === 'TIT2') ch.title = text(sf.data);
        else if (sf.id === 'WXXX') { const d = sf.data; const z2 = d.indexOf(0, 1); const u = d.toString('latin1', (d[0] === 1 || d[0] === 2) ? z2 + 2 : z2 + 1).replace(/\0+$/, '').trim(); if (/^https?:\/\//i.test(u)) ch.url = u; }
      }
      chapters.push(ch);
    }
    return fixChapters(chapters);
  }
  async function id3Chapters(e) {
    let head;
    if (e.dl_state === 'done' && e.dl_path && fs.existsSync(e.dl_path)) {
      const fd = await fs.promises.open(e.dl_path, 'r');
      try {
        const h = Buffer.alloc(10); await fd.read(h, 0, 10, 0);
        if (h.toString('latin1', 0, 3) !== 'ID3') return [];
        const size = Math.min(MAX_ID3, 10 + (((h[6] & 0x7f) << 21) | ((h[7] & 0x7f) << 14) | ((h[8] & 0x7f) << 7) | (h[9] & 0x7f)));
        head = Buffer.alloc(size); await fd.read(head, 0, size, 0);
      } finally { await fd.close(); }
    } else {
      if (!/^https?:\/\//i.test(e.audio_url)) return [];
      const h = await getHead(e.audio_url, 10);
      if (h.toString('latin1', 0, 3) !== 'ID3') return [];
      const size = 10 + (((h[6] & 0x7f) << 21) | ((h[7] & 0x7f) << 14) | ((h[8] & 0x7f) << 7) | (h[9] & 0x7f));
      if (size > MAX_ID3) return [];
      head = await getHead(e.audio_url, size);
    }
    return readId3Chapters(head);
  }
  const isMp3 = (e) => /mpeg|mp3/i.test(e.mime || '') || /\.mp3(\?|$)/i.test(e.audio_url || '');
  async function chapters(id) {
    const e = db().prepare('SELECT id, audio_url, mime, dl_state, dl_path, chapters_url, chapters_inline, is_video FROM episodes WHERE id=?').get(id);
    if (!e) return [];
    if (e.chapters_inline) { try { const c = fixChapters(JSON.parse(e.chapters_inline)); if (c.length) return c; } catch { /* broken: try the others */ } }
    if (e.chapters_url) { try { const c = await cached(e.chapters_url, async () => readChapterJson(await getText(e.chapters_url))); if (c.length) return c; } catch { /* not loadable */ } }
    if (isMp3(e) && !e.is_video) { try { return await cached('id3:' + e.audio_url, () => id3Chapters(e)); } catch { return []; } }
    return [];
  }

  /* ---------- Transcripts ---------- */
  const PREF = [/json/, /vtt/, /srt|subrip/, /html/, /plain|text/];
  const rank = (t) => { const i = PREF.findIndex((re) => re.test(t.type || t.url)); return i < 0 ? 99 : i; };
  const stamp = (s) => { const m = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/.exec(s); return m ? (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + (+m[3]) + Number('0.' + m[4]) : NaN; };
  const cleanText = (s) => s.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
  // Cues of WebVTT and SRT: blocks with a time line 'start --> end' and text lines (a voice tag <v Name> names the speaker)
  function readCues(text) {
    const out = [];
    for (const block of text.replace(/\r/g, '').split(/\n\s*\n/)) {
      const lines = block.split('\n'); const i = lines.findIndex((l) => l.includes('-->'));
      if (i < 0) continue;
      const [a, b] = lines[i].split('-->');
      let body = lines.slice(i + 1).join(' '), speaker = '';
      const v = /<v(?:\.[^ >]*)?\s+([^>]+)>/.exec(body); if (v) speaker = v[1].trim();
      body = cleanText(body);
      if (body) out.push({ start: stamp(a), end: stamp(b), speaker, text: body });
    }
    return out.filter((c) => Number.isFinite(c.start));
  }
  function readJson(text) {
    const j = JSON.parse(text);
    return (Array.isArray(j.segments) ? j.segments : []).map((s) => ({ start: Number(s.startTime), end: Number(s.endTime), speaker: String(s.speaker || ''), text: cleanText(String(s.body || '')) }))
      .filter((s) => Number.isFinite(s.start) && s.text);
  }
  // Untimed text: paragraphs of an HTML page or a text file
  function readParagraphs(text, html) {
    const t = html ? text.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<\/(p|div|li|h\d)>|<br\s*\/?>/gi, '\n\n') : text;
    return t.split(/\n\s*\n|\r\n\s*\r\n/).map((p) => cleanText(p)).filter(Boolean).slice(0, 5000).map((p) => ({ start: null, end: null, speaker: '', text: p }));
  }
  // Joins short pieces into sections (same speaker, up to the end of a sentence after at least 8 seconds, at most about 30 seconds)
  function join(segs) {
    const out = [];
    for (const s of segs) {
      const last = out[out.length - 1];
      const ends = last && /[.!?…»"“”]$/.test(last.text);
      if (last && last.speaker === s.speaker && s.start - last.start < 30 && !(ends && s.start - last.start >= 8)) {
        last.text += ' ' + s.text; if (Number.isFinite(s.end)) last.end = s.end;
      } else out.push({ ...s });
    }
    return out;
  }
  async function transcript(id) {
    const e = db().prepare('SELECT transcripts FROM episodes WHERE id=?').get(id);
    let list = []; try { list = JSON.parse((e && e.transcripts) || '[]'); } catch {}
    list = list.filter((t) => t && /^https?:\/\//i.test(t.url)).sort((a, b) => rank(a) - rank(b));
    for (const t of list) {
      try {
        return await cached('tr:' + t.url, async () => {
          const text = await getText(t.url), kind = rank(t);
          let segs = kind === 0 ? readJson(text) : kind <= 2 ? readCues(text) : readParagraphs(text, kind === 3);
          // (a file whose type is wrong: look at the content)
          if (!segs.length && /-->/.test(text)) segs = readCues(text);
          if (!segs.length) segs = readParagraphs(text, /<\w+[^>]*>/.test(text));
          const timed = segs.length > 0 && segs.every((s) => Number.isFinite(s.start));
          return { timed, lang: t.lang || '', segments: (timed ? join(segs) : segs).slice(0, 20000) };
        });
      } catch { /* next transcript file */ }
    }
    return null;
  }
  // Removes old entries of the cache (at startup)
  const cleanup = () => db().prepare('DELETE FROM ext_cache WHERE fetched_at < ?').run(Date.now() - CACHE_DAYS * 864e5);

  return { chapters, transcript, cleanup, readId3Chapters, readCues, readJson, join };
}

module.exports = { create };
