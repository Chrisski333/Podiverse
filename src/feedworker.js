'use strict';
// Feed parser: runs in a worker thread (started by main.js) so that parsing large feeds (thousands of episodes) does not block the UI.
// Handles two kinds of jobs: podcast feeds (RSS) and OPML files (list of feeds).
const { parentPort } = require('worker_threads');
const { XMLParser } = require('fast-xml-parser');

// XML parser: attributes are kept with the prefix '@_', values are not converted to numbers automatically (titles such as '007' stay text).
// These tags are always lists, even if they occur only once: item, itunes:category, enclosure.
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: true,
  htmlEntities: true,
  isArray: (name) => name === 'item' || name === 'itunes:category' || name === 'enclosure',
});

// Gets the text of a node (which can be a string, an object with '#text' or a list, depending on the structure); empty if nothing is present
const txt = (v) => {
  if (v == null) return '';
  if (Array.isArray(v)) return txt(v[0]);
  if (typeof v === 'object') return txt(v['#text']);
  return String(v);
};
// Gets an attribute of a node (also if the node is a list)
const attr = (v, a) => (v && typeof v === 'object' ? (Array.isArray(v) ? attr(v[0], a) : v['@_' + a]) : undefined);

// Removes HTML tags and converts the most important HTML entities to text (for title, author, copyright, snippet)
function stripTags(s) {
  return s.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
}

// Duration from the feed in seconds: supports '3600', '3600.5' as well as 'MM:SS' and 'HH:MM:SS'
function parseDuration(v) {
  const s = txt(v).trim();
  if (!s) return 0;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(parseFloat(s));
  const parts = s.split(':').map((x) => parseFloat(x) || 0);
  let sec = 0;
  for (const p of parts) sec = sec * 60 + p;
  return Math.round(sec);
}

// File extensions by which a video podcast is recognised
const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv)(\?|$)/i;

// Parses an RSS feed: returns { show, episodes }. Throws an error if there is no valid podcast feed.
// Show data: title, author/publisher, description, cover, link, copyright, categories (all top-level categories), language (main part only, e.g. 'en-US' -> 'en').
function parse(xml) {
  const doc = parser.parse(xml);
  const ch = doc && doc.rss && doc.rss.channel;
  const channel = Array.isArray(ch) ? ch[0] : ch;
  if (!channel) throw new Error('Not a valid podcast feed');
  const cats = channel['itunes:category'];
  const show = {
    title: stripTags(txt(channel.title)),
    author: stripTags(txt(channel['itunes:author']) || txt(channel.managingEditor)),
    description: txt(channel['itunes:summary']) || txt(channel.description),
    image: attr(channel['itunes:image'], 'href') || txt(channel.image && channel.image.url) || null,
    link: txt(channel.link) || null,
    copyright: stripTags(txt(channel.copyright) || txt(channel['itunes:copyright'])).slice(0, 500),
    categories: [...new Set((cats || []).map((c) => String(attr(c, 'text') || '').trim()).filter(Boolean))],
    language: String(txt(channel.language) || '').trim().toLowerCase().split(/[-_]/)[0].slice(0, 8),
  };
  show.description = show.description.slice(0, 8000);
  // Episodes: only entries with an audio/video attachment (enclosure) are taken over
  const episodes = [];
  for (const it of channel.item || []) {
    const enc = (it.enclosure && it.enclosure[0]) || null;
    let url = enc && enc['@_url'];
    let mime = (enc && enc['@_type']) || '';
    if (!url) {
      const mc = it['media:content'];
      const m = Array.isArray(mc) ? mc[0] : mc;
      if (m && m['@_url']) { url = m['@_url']; mime = m['@_type'] || ''; }
    }
    if (!url) continue;
    const desc = txt(it['content:encoded']) || txt(it.description) || txt(it['itunes:summary']);
    const guid = txt(it.guid) || url;
    const t = Date.parse(txt(it.pubDate));
    episodes.push({
      guid,
      title: stripTags(txt(it.title)) || '(untitled)',
      snippet: stripTags(desc).slice(0, 240),
      description: desc.slice(0, 30000),
      pub: Number.isFinite(t) ? t : 0,
      duration: parseDuration(it['itunes:duration']),
      url,
      mime,
      isVideo: /^video\//i.test(mime) || VIDEO_EXT.test(url) ? 1 : 0,
      image: attr(it['itunes:image'], 'href') || null,
      season: parseInt(txt(it['itunes:season'])) || null,
      episodeNo: parseInt(txt(it['itunes:episode'])) || null,
    });
  }
  // Video podcast if one of the 5 newest episodes is a video
  show.isVideo = episodes.slice(0, 5).some((e) => e.isVideo) ? 1 : 0;
  return { show, episodes };
}

// Messages from main.js: { id, xml, outlines }. The reply contains the same id so that main.js can assign it to the right job.
parentPort.on('message', ({ id, xml, outlines }) => {
  try {
    if (outlines) {
      // OPML: collect all <outline> entries with a feed address (xmlUrl) - also from nested folders; the spelling of the attribute is handled generously
      const doc = parser.parse(xml);
      const out = [];
      (function walk(o) {
        if (!o) return;
        if (Array.isArray(o)) return o.forEach(walk);
        if (typeof o !== 'object') return;
        const xu = o['@_xmlUrl'] || o['@_xmlurl'] || o['@_xmlURL'];
        if (xu) out.push({ url: String(xu), title: o['@_title'] || o['@_text'] || '' });
        for (const k of Object.keys(o)) if (k === 'outline' || k === 'body' || k === 'opml') walk(o[k]);
      })(doc.opml);
      parentPort.postMessage({ id, result: out });
    } else {
      parentPort.postMessage({ id, result: parse(xml) });
    }
  } catch (e) {
    parentPort.postMessage({ id, error: String(e.message || e) });
  }
});
