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

/* ---------- Repair of malformed feeds ---------- */
// Many podcast feeds are not well-formed XML. Simple defects are corrected automatically so that such podcasts can still be subscribed:
//   wrapTextElements()  text elements (title, description, summary, content:encoded, ...) whose content contains raw markup - e.g.
//                       unescaped HTML such as <br>, '<' in the text or '<?php' - get their content wrapped in CDATA. Otherwise the parser
//                       either fails or, worse, silently takes the HTML for feed elements, so that e.g. the audio file of an episode is lost.
//                       Applied to every feed; it only touches elements that contain raw markup, well-formed feeds stay unchanged.
//   repairXml()         used only when the feed cannot be parsed: removes everything before the first '<' (BOM, PHP warnings) and after the
//                       closing </rss> / </opml>, completes an XML declaration without '?>', closes unclosed CDATA sections and escapes
//                       stray '<?' that do not start a complete processing instruction.
// Text elements whose content is protected by wrapTextElements (also with the itunes: prefix, see TEXT_RE)
const TEXT_TAGS = ['title', 'description', 'summary', 'subtitle', 'content:encoded', 'copyright', 'author', 'itunes:title', 'itunes:summary', 'itunes:subtitle', 'itunes:author'];
// <tag attrs>content</tag> - not for self-closing elements (<tag/> or <tag />)
const TEXT_RE = new RegExp(`<(${TEXT_TAGS.join('|')})((?:\\s[^>]*[^/>])|\\s)?>([\\s\\S]*?)</\\1\\s*>`, 'g');
// Complete CDATA sections (their content is taken literally)
const CDATA_RE = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
// Text as one CDATA section; ']]>' inside the text is split so that it does not end the section early
const asCdata = (text) => '<![CDATA[' + text.replace(/\]\]>/g, ']]]]><![CDATA[>') + ']]>';
function wrapTextElements(xml) {
  return xml.replace(TEXT_RE, (m, tag, attrs, inner) => {
    // Only raw markup outside CDATA needs protection (comments in the text are left out as well)
    const outside = inner.replace(CDATA_RE, '').replace(/<!--[\s\S]*?-->/g, '');
    if (!outside.includes('<')) return m;
    // The text of the existing CDATA sections is kept as it is, the rest becomes part of one new CDATA section
    // (the opening of a CDATA section that is never closed is dropped)
    return `<${tag}${attrs || ''}>${asCdata(inner.replace(CDATA_RE, (_, c) => c).replace(/<!\[CDATA\[/g, ''))}</${tag}>`;
  });
}
function repairXml(xml) {
  let s = xml;
  // Junk before the first tag (byte order mark, PHP warnings, empty lines) and after the end of the document
  const first = s.indexOf('<'); if (first > 0) s = s.slice(first);
  const end = Math.max(s.toLowerCase().lastIndexOf('</rss>') + 6, s.toLowerCase().lastIndexOf('</opml>') + 7);
  if (end > 6) s = s.slice(0, end);
  // XML declaration without the closing '?' (<?xml version="1.0">)
  s = s.replace(/^<\?xml([^>]*?)\?\s*>|^<\?xml([^>]*)>/i, (m, a, b) => `<?xml${a !== undefined ? a : b}?>`);
  // Unclosed CDATA section: close it before the next closing tag
  let out = '', pos = 0;
  for (;;) {
    const st = s.indexOf('<![CDATA[', pos);
    if (st < 0) { out += s.slice(pos); break; }
    const en = s.indexOf(']]>', st + 9), next = s.indexOf('<![CDATA[', st + 9);
    if (en >= 0 && (next < 0 || en < next)) { out += s.slice(pos, en + 3); pos = en + 3; continue; }
    const close = s.indexOf('</', st + 9);
    const cut = close >= 0 && (next < 0 || close < next) ? close : next >= 0 ? next : s.length;
    out += s.slice(pos, cut) + ']]>'; pos = cut;
  }
  s = out;
  // Stray '<?' outside CDATA and comments: a processing instruction is only kept if it is complete ('?>' before the next '<')
  return s.split(/(<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->)/).map((part, i) => (i % 2 ? part
    : part.replace(/<\?/g, (m, at) => { const q = part.indexOf('?>', at + 2), lt = part.indexOf('<', at + 2); return q >= 0 && (lt < 0 || q < lt) ? m : '&lt;?'; }))).join('');
}
// Parses XML; if that fails, the repaired document is parsed. If the repair does not help either, the original error is reported.
function parseLenient(xml, repairText) {
  const src = repairText ? wrapTextElements(xml) : xml;
  try { return parser.parse(src); }
  catch (e) {
    try { return parser.parse(repairText ? wrapTextElements(repairXml(xml)) : repairXml(xml)); } catch { throw e; }
  }
}

// File extensions by which a video podcast is recognised
const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv)(\?|$)/i;

// Parses an RSS feed: returns { show, episodes }. Throws an error if there is no valid podcast feed. Malformed feeds are repaired first
// as far as possible (see parseLenient).
// Show data: title, author/publisher, description, cover, link, copyright, categories (all top-level categories), language (main part only, e.g. 'en-US' -> 'en').
function parse(xml) {
  const doc = parseLenient(xml, true);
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
      const doc = parseLenient(xml, false);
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
