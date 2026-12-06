'use strict';
// Reading of feeds: parses podcast feeds (RSS) and OPML files, repairs malformed XML (see 'Repair of malformed feeds') and computes the
// fingerprint of a feed. Pure functions without access to the database or the network; used by the feed worker thread of the main
// process (feedworker.js) and by the update process (updater.js).
const crypto = require('crypto');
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
// (all numeric entities such as &#8364; / &#x20AC; and the named ones of ENTITIES, e.g. &uuml; - which feeds often use although XML does not know them)
function stripTags(s) {
  return decodeEntities(s.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}
// Named HTML entities that occur in feeds (Latin-1 letters and the usual punctuation); &amp; is decoded last so that '&amp;uuml;' stays '&uuml;'
const ENTITIES = { nbsp: ' ', lt: '<', gt: '>', quot: '"', apos: "'", copy: '©', reg: '®', trade: '™', hellip: '…', ndash: '–', mdash: '—',
  lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', laquo: '«', raquo: '»', bull: '•', middot: '·', euro: '€', pound: '£',
  yen: '¥', cent: '¢', sect: '§', para: '¶', deg: '°', plusmn: '±', times: '×', divide: '÷', frac12: '½', frac14: '¼', frac34: '¾', iexcl: '¡', iquest: '¿',
  szlig: 'ß', auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú',
  Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', agrave: 'à', egrave: 'è', igrave: 'ì', ograve: 'ò', ugrave: 'ù', Agrave: 'À',
  Egrave: 'È', acirc: 'â', ecirc: 'ê', icirc: 'î', ocirc: 'ô', ucirc: 'û', Ecirc: 'Ê', atilde: 'ã', otilde: 'õ', ntilde: 'ñ', Ntilde: 'Ñ',
  ccedil: 'ç', Ccedil: 'Ç', euml: 'ë', iuml: 'ï', yuml: 'ÿ', aring: 'å', Aring: 'Å', aelig: 'æ', AElig: 'Æ', oslash: 'ø', Oslash: 'Ø' };
function decodeEntities(s) {
  return s.replace(/&#(\d+);|&#x([0-9a-f]+);/gi, (m, d, x) => { const c = d ? +d : parseInt(x, 16); try { return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : m; } catch { return m; } })
    .replace(/&([A-Za-z]+[0-9]*);/g, (m, n) => (n !== 'amp' && ENTITIES[n] !== undefined ? ENTITIES[n] : m)).replace(/&amp;/g, '&');
}

// A node that may occur once or several times as a list
const list = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
// A web address (http/https) or null
const webUrl = (u) => (typeof u === 'string' && /^https?:\/\/\S+$/i.test(u.trim()) ? u.trim().slice(0, 2000) : null);
// Point in time in seconds with fractions: '3600', '12.5', 'MM:SS(.mmm)', 'HH:MM:SS(.mmm)'; NaN if not readable
function parseTime(v) {
  const s = String(v == null ? '' : v).trim();
  if (!/^\d+(:\d+){0,2}(\.\d+)?$/.test(s)) return NaN;
  return s.split(':').reduce((sec, p) => sec * 60 + parseFloat(p), 0);
}
// Podcasting 2.0 and Podlove extras of a channel or item:
//   persons      <podcast:person role group img href>Name</podcast:person>  -> [{ name, role, group, img, href }]
//   transcripts  <podcast:transcript url type language rel/>                -> [{ url, type, lang, rel }]
//   chapters     <podcast:chapters url type/> (JSON file, loaded when needed) -> chaptersUrl,
//                <psc:chapters><psc:chapter start title href image/></psc:chapters> (Podlove, inside the feed) -> chapters [{ start, title, url, img }]
function persons(node) {
  return list(node['podcast:person']).map((p) => ({
    name: stripTags(txt(p)).slice(0, 200),
    role: String(attr(p, 'role') || 'host').trim().toLowerCase().slice(0, 40),
    group: String(attr(p, 'group') || '').trim().toLowerCase().slice(0, 40),
    img: webUrl(attr(p, 'img')), href: webUrl(attr(p, 'href')),
  })).filter((p) => p.name).slice(0, 50);
}
function transcripts(it) {
  return list(it['podcast:transcript']).map((t) => ({
    url: webUrl(attr(t, 'url')), type: String(attr(t, 'type') || '').trim().toLowerCase().slice(0, 60),
    lang: String(attr(t, 'language') || '').trim().toLowerCase().slice(0, 20), rel: String(attr(t, 'rel') || '').trim().toLowerCase().slice(0, 20),
  })).filter((t) => t.url).slice(0, 8);
}
function pscChapters(it) {
  const node = list(it['psc:chapters'])[0];
  if (!node || typeof node !== 'object') return null;
  const chs = list(node['psc:chapter']).map((c) => ({ start: parseTime(attr(c, 'start')), title: stripTags(String(attr(c, 'title') || '')).slice(0, 300), url: webUrl(attr(c, 'href')), img: webUrl(attr(c, 'image')) }))
    .filter((c) => Number.isFinite(c.start)).slice(0, 500);
  return chs.length ? chs : null;
}

// Longest snippet of an episode description (2.1.0: 800 instead of 240 characters - the episode rows show two lines of it, and on a wide
// screen two lines hold far more than 240 characters; the UI shortens it to what fits, see fitSnippet in app.js)
const SNIP_MAX = 800;
// Shortens a text to at most 'max' characters at a word boundary (never inside a word) and marks the cut with ' […]'
function clip(text, max) {
  if (text.length <= max) return text;
  let cut = text.slice(0, max - 4);
  const sp = cut.search(/\s\S*$/);
  if (sp > max / 2) cut = cut.slice(0, sp);
  return cut.replace(/[\s,;:–—-]+$/, '') + ' […]';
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
//   wrapTextElements()  text elements (title, description, summary, content:encoded, keywords, ... see TEXT_NAMES) whose content contains raw
//                       markup - e.g. unescaped HTML such as <br>, '<' in the text or '<?php' - get their content wrapped in CDATA. Otherwise
//                       the parser either fails or, worse, silently takes the HTML for feed elements, so that e.g. the audio file of an
//                       episode is lost. Applied to every feed; it only touches elements that contain raw markup, well-formed feeds stay unchanged.
//   repairXml()         used only when the feed cannot be parsed: removes invisible control characters, everything before the first '<'
//                       (BOM, PHP warnings) and after the closing </rss> / </opml>, completes an XML declaration without '?>', closes
//                       unclosed CDATA sections and turns every '<?' except the XML declaration at the start into text (also stylesheet
//                       lines like <?xml-stylesheet ...?>), as well as '<!' that starts neither a comment, CDATA nor DOCTYPE;
//                       the XML declaration is replaced by a clean one (the text has already been decoded, see decodeFeed in main.js),
//                       attributes with missing or unbalanced quotes are rebuilt (see fixAttrs), and a cut-off feed is closed after its
//                       last complete episode. '<' that cannot start a tag becomes text. Finally balanceTags() drops stray closing tags
//                       and closes elements that were left open.
//   parse() also uses the repair when the parser does not fail but loses episodes on the way (fewer items/enclosures than the feed has) -
//   some defects do not raise an error, e.g. unquoted attributes or '<!' inside an element.
// Text elements whose content is protected by wrapTextElements: the local names below, with or without a namespace prefix
// (itunes:, media:, googleplay:, dc:, content:, ...), e.g. title, itunes:summary, media:description, content:encoded, itunes:keywords
const TEXT_NAMES = ['title', 'description', 'summary', 'subtitle', 'encoded', 'copyright', 'author', 'creator', 'keywords', 'managingEditor', 'webMaster', 'link', 'guid', 'name', 'email'];
// <tag attrs>content</tag> - not for self-closing elements (<tag/> or <tag />)
const TEXT_RE = new RegExp(`<((?:[\\w.-]+:)?(?:${TEXT_NAMES.join('|')}))((?:\\s[^>]*[^/>])|\\s)?>([\\s\\S]*?)</\\1\\s*>`, 'g');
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
// Rebuilds the attribute text of a start tag. A value counts as properly quoted only if the closing quote is followed by a space, '/'
// or the end; otherwise (missing closing quote) the value ends at the next space.
const ATTR_RE = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"<>]*)"(?=[\s/]|$)|'([^'<>]*)'(?=[\s/]|$)|["']?([^\s"'<>]*)["']?)/g;
function fixAttrs(attrs) {
  let out = '', m;
  ATTR_RE.lastIndex = 0;
  while ((m = ATTR_RE.exec(attrs))) {
    const v = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4];
    out += ` ${m[1]}="${v.replace(/"/g, '&quot;')}"`;
    if (!m[0].length) ATTR_RE.lastIndex++;
  }
  return out;
}
// Characters that are not allowed in XML 1.0 (control characters except tab, line feed and carriage return)
const BAD_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;
// A complete processing instruction (<?name ...?>) at the start of a text part, without '<' inside
const PI_RE = /^<\?[A-Za-z_][\w.:-]*(?:\s[^<]*?)?\?>/;
function repairXml(xml) {
  let s = xml.replace(BAD_CHARS, '');
  // Junk before the first tag (byte order mark, PHP warnings, empty lines) and after the end of the document
  const first = s.indexOf('<'); if (first > 0) s = s.slice(first);
  const lower = s.toLowerCase();
  const end = Math.max(lower.lastIndexOf('</rss>') + 6, lower.lastIndexOf('</opml>') + 7);
  if (end > 6) s = s.slice(0, end);
  // Cut off feed (the download broke off, the end is missing): keep everything up to the last complete episode and close the document
  else if (lower.includes('<rss')) { const li = lower.lastIndexOf('</item>'); s = (li >= 0 ? s.slice(0, li + 7) : s) + '</channel></rss>'; }
  // The XML declaration is replaced by a clean one - also if it lacks the '?' or has unbalanced quotes (<?xml version="1.0' ...>)
  s = s.replace(/^<\?xml\b[^>]*>/i, '<?xml version="1.0"?>');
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
  // '<?' and '<!' outside CDATA and comments. Only the XML declaration at the very start (replaced by a clean one above) stays a
  // processing instruction; every other '<?' becomes text - also stylesheet lines such as <?xml-stylesheet href="s.xsl type="text/xsl"?>
  // in front of the root element, which a podcast app does not need. (The parser skips quoted text while looking for '?>', so a '<?'
  // with unbalanced quotes or a stray '<?' followed by an apostrophe - "<? don't" - runs past the end of the feed: 'Pi Tag is not closed'.)
  let offset = 0;
  return s.split(/(<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->)/).map((part, i) => {
    const base = offset; offset += part.length;
    if (i % 2) return part;
    return part.replace(/<([?!])/g, (m, c, at) => {
      if (c === '!') return /^<!DOCTYPE/i.test(part.slice(at, at + 9)) ? m : '&lt;!';
      return base + at === 0 && PI_RE.test(part.slice(at)) ? m : '&lt;?';
    // '<' that cannot start a tag ('a < b', "<'link>", '</ ') becomes text as well
    }).replace(/<(?![A-Za-z_\/!?]|&lt;)|<\/(?![A-Za-z_])/g, (m) => '&lt;' + m.slice(1))
    // Then the attributes of start tags are rebuilt: values without quotes (url=https://x/a.mp3), with a missing closing quote
    // (url="https://x/a.mp3 length="1") or with mixed quotes all become name="value"; anything that is no attribute is dropped
    // (also junk right after the name such as <itunes:summary'> - a quote there would make the parser run past the end of the tag)
      .replace(/<([A-Za-z_][\w:.-]*)([^<>]*?)(\/?)>/g, (m, name, attrs, slash) => `<${name}${fixAttrs(attrs)}${slash}>`);
  }).join('');
}
// Parses XML; if that fails, the repaired document is parsed. If the repair does not help either, the error that remains after the repair
// is reported (it tells more about the actual defect than the first one, which the repair may already have fixed).
function parseLenient(xml, repairText) {
  try { return parser.parse(repairText ? wrapTextElements(xml) : xml); }
  catch { return parseRepaired(xml, repairText); }
}
const parseRepaired = (xml, repairText) => { const fixed = repairXml(xml); return parser.parse(balanceTags(repairText ? wrapTextElements(fixed) : fixed)); };
// Balances the tags (last step of the repair): a closing tag without a matching open element is dropped, elements that are still open
// when an outer element closes are closed right before it, and elements still open at the end are closed there. Without this a single
// stray closing tag (e.g. a lost </description>) makes the parser lose all following episodes. CDATA, comments, processing
// instructions and DOCTYPE are left alone; self-closing tags do not count.
const TAG_RE = /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([A-Za-z_][\w:.-]*)(?:\s[^<>]*?)?(\/?)>/g;
function balanceTags(s) {
  const out = [], stack = [];
  let last = 0, m;
  TAG_RE.lastIndex = 0;
  while ((m = TAG_RE.exec(s))) {
    const [whole, close, name, self] = m;
    if (!name || self) continue;
    if (!close) { stack.push(name); continue; }
    const at = stack.lastIndexOf(name);
    if (at < 0) { out.push(s.slice(last, m.index)); last = m.index + whole.length; continue; } // stray closing tag: drop it
    const open = stack.splice(at).slice(1).reverse(); // elements opened inside it and never closed
    if (open.length) { out.push(s.slice(last, m.index), open.map((n) => `</${n}>`).join('')); last = m.index; }
  }
  out.push(s.slice(last), stack.reverse().map((n) => `</${n}>`).join(''));
  return out.join('');
}

// File extensions by which a video podcast is recognised
const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv)(\?|$)/i;

// Parses an RSS feed: returns { show, episodes }. Throws an error if there is no valid podcast feed. Malformed feeds are repaired first
// as far as possible (see parseLenient).
// Show data: title, author/publisher, description, cover, link, copyright, categories (all top-level categories), language (main part only, e.g. 'en-US' -> 'en').
function parse(xml) {
  let result = readFeed(parseLenient(xml, true));
  // Some defects do not make the parser fail but swallow parts of the feed. If fewer episodes came out than the feed has items with an
  // audio/video file, the repaired document is tried as well and the result with more episodes is used.
  const items = (xml.match(/<item[\s>]/gi) || []).length, media = (xml.match(/<(enclosure|media:content)[\s>/]/gi) || []).length;
  if (!result || result.episodes.length < Math.min(items, media)) {
    let other = null;
    try { other = readFeed(parseRepaired(xml, true)); } catch { /* keep the first result */ }
    if (other && (!result || other.episodes.length > result.episodes.length)) result = other;
  }
  if (!result) throw new Error('Not a valid podcast feed');
  return result;
}
// Namespaces of the podcast extensions: feeds may bind them to other prefixes than the usual ones (e.g. xmlns:podcastindex= or
// xmlns:pi= instead of xmlns:podcast=, xmlns:podlove= instead of xmlns:psc=). The prefixes of a feed are read from the xmlns attributes of
// rss and channel; the tags with another prefix are copied to the usual name (see aliasNs), so that the readers below find them.
const NS = [
  [/podcastindex\.org\/namespace\/1\.0|podcastindex-org\/podcast-namespace/i, 'podcast', ['person', 'transcript', 'chapters']],
  [/podlove\.org\/simple-chapters/i, 'psc', ['chapters']],
];
function nsAliases(...nodes) {
  const out = [];
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    for (const [k, v] of Object.entries(node)) {
      const m = /^@_xmlns:(.+)$/.exec(k);
      if (!m) continue;
      for (const [re, std, tags] of NS) if (re.test(String(v)) && m[1] !== std) out.push([m[1], std, tags]);
    }
  }
  return out;
}
function aliasNs(node, aliases) {
  if (!node || typeof node !== 'object') return;
  for (const [pre, std, tags] of aliases) {
    for (const tag of tags) {
      const v = node[pre + ':' + tag];
      if (v != null && node[std + ':' + tag] == null) node[std + ':' + tag] = v;
    }
    // Podlove chapters: also the inner chapter tags
    if (std === 'psc') for (const c of list(node['psc:chapters'])) if (c && typeof c === 'object' && c[pre + ':chapter'] != null && c['psc:chapter'] == null) c['psc:chapter'] = c[pre + ':chapter'];
  }
}
// Reads show and episodes from the parsed document (null if it is not an RSS feed)
function readFeed(doc) {
  const ch = doc && doc.rss && doc.rss.channel;
  const channel = Array.isArray(ch) ? ch[0] : ch;
  if (!channel || typeof channel !== 'object') return null;
  const aliases = nsAliases(doc.rss, channel);
  if (aliases.length) { aliasNs(channel, aliases); for (const it of channel.item || []) aliasNs(it, aliases); }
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
    // new address announced by the podcaster when the feed moves (main.js adopts it, see refreshShow)
    newFeedUrl: txt(channel['itunes:new-feed-url']).trim() || null,
    persons: persons(channel),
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
      snippet: clip(stripTags(desc), SNIP_MAX),
      description: desc.slice(0, 30000),
      pub: Number.isFinite(t) ? t : 0,
      duration: parseDuration(it['itunes:duration']),
      url,
      mime,
      isVideo: /^video\//i.test(mime) || VIDEO_EXT.test(url) ? 1 : 0,
      image: attr(it['itunes:image'], 'href') || null,
      season: parseInt(txt(it['itunes:season'])) || null,
      episodeNo: parseInt(txt(it['itunes:episode'])) || null,
      chaptersUrl: webUrl(attr(it['podcast:chapters'], 'url')),
      chapters: pscChapters(it),
      transcripts: transcripts(it),
      persons: persons(it),
    });
  }
  // Video podcast if one of the 5 newest episodes is a video
  show.isVideo = episodes.slice(0, 5).some((e) => e.isVideo) ? 1 : 0;
  return { show, episodes };
}

// Fingerprint of a feed: SHA-1 of its text plus PARSER_VERSION. If a feed has the same fingerprint as at its last update, nothing in it
// changed: main.js then skips parsing and writing it (most feeds do not change between two updates, and most servers do not support
// conditional requests). PARSER_VERSION is raised whenever the reading of feeds changes, so that every feed is read anew once.
const PARSER_VERSION = '2.0.2';
const fingerprint = (xml) => crypto.createHash('sha1').update(PARSER_VERSION).update(xml).digest('hex');

// OPML: collects all <outline> entries with a feed address (xmlUrl) - also from nested folders; the spelling of the attribute is handled
// generously. Returns [{ url, title }].
function parseOutlines(xml) {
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
  return out;
}
// Reads a feed unless its fingerprint equals prevHash: { ...parse(xml), hash } or { unchanged: true, hash }
function readFeedText(xml, prevHash) {
  const hash = fingerprint(xml);
  return hash === prevHash ? { unchanged: true, hash } : { ...parse(xml), hash };
}

module.exports = { parse, parseOutlines, readFeedText, fingerprint, parseTime, clip, stripTags, SNIP_MAX };
