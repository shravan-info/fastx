/* Fastx shard engine — searches the static index hosted in the fastx-data repo
   (shravan-info/fastx-data): meta.json + domains.json + idx/*.tsv + docs/*.tsv */
(() => {
'use strict';
const BASES = ['https://shravan-info.github.io/fastx-data/', 'https://cdn.jsdelivr.net/gh/shravan-info/fastx-data@main/'];
const STOP = new Set(['the','a','an','in','on','at','to','for','of','and','or','is','are','was','were','be','by','with','as','it','this','that','from','how','what','why','when','where','who','which','can','will','do','does','did','not','but','if','so','my','your','we','they','he','she']);

let initPromise = null, baseUrl = null, meta = null, domainUrls = {};
const idxCache = new Map(), docCache = new Map();

async function getText(url) { const r = await fetch(url); if (!r.ok) throw Error('HTTP ' + r.status); return r.text(); }
async function getJSON(url) { const r = await fetch(url); if (!r.ok) throw Error('HTTP ' + r.status); return r.json(); }

function fnv1a(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16).padStart(8, '0').slice(0, 3);
}

function tokenize(q) {
  return q.toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(t => t.length > 1 && !STOP.has(t));
}

function init() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    for (const base of BASES) {
      try {
        const [m, d] = await Promise.all([getJSON(base + 'meta.json'), getJSON(base + 'domains.json')]);
        const shardSize = m.docShardSize || m.docs_per_file;
        if (!shardSize || !d) continue;
        meta = {
          shardSize,
          docsPerFolder: m.docsPerFolder || 100,
          totalDocs: m.totalDocs || m.total_pages || 0,
          totalDomains: Array.isArray(d) ? d.length : Object.keys(d).length
        };
        domainUrls = {};
        const entries = Array.isArray(d) ? d.map((u, i) => [String(i + 1), u]) : Object.entries(d);
        for (const [id, url] of entries) {
          const u = String(url || '').replace(/\/+$/, '');
          if (u) domainUrls[String(id)] = u;
        }
        baseUrl = base;
        return true;
      } catch (_) {}
    }
    return false;
  })();
  return initPromise;
}

async function fetchIdx(hash) {
  if (idxCache.has(hash)) return idxCache.get(hash);
  try {
    const text = await getText(baseUrl + 'idx/' + hash[0] + '/' + hash + '.tsv');
    const map = new Map();
    for (const line of text.split('\n')) {
      const tab = line.indexOf('\t');
      if (tab <= 0) continue;
      const term = line.slice(0, tab);
      const postings = [];
      for (const pair of line.slice(tab + 1).split(',')) {
        const c = pair.indexOf(':');
        if (c > 0) postings.push([+pair.slice(0, c), +pair.slice(c + 1) || 1]);
      }
      map.set(term, postings);
    }
    idxCache.set(hash, map);
    return map;
  } catch (_) { idxCache.set(hash, null); return null; }
}

async function fetchDocs(ids) {
  const { shardSize, docsPerFolder } = meta;
  const byShard = new Map();
  for (const id of ids) {
    const s = Math.floor(id / shardSize);
    if (!byShard.has(s)) byShard.set(s, []);
    byShard.get(s).push(id);
  }
  const out = new Map();
  await Promise.all([...byShard.keys()].map(async s => {
    const folder = String(Math.floor(s / docsPerFolder)).padStart(2, '0');
    const file = String(s).padStart(4, '0');
    const path = 'docs/' + folder + '/' + file + '.tsv';
    let map = docCache.get(path);
    if (map === undefined) {
      try {
        const text = await getText(baseUrl + path);
        map = new Map();
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (!line) continue;
          const cols = line.split('\t');
          if (cols.length < 2 || !cols[1]) continue;
          const docId = s * shardSize + i;
          const domainUrl = domainUrls[String(cols[0].trim())] || '';
          let p = cols[1].trim();
          if (p && !p.startsWith('/')) p = '/' + p;
          map.set(docId, {
            id: docId,
            url: domainUrl ? domainUrl + p : p,
            title: (cols[2] || cols[1]).trim(),
            snippet: cols.slice(3).join(' ').replace(/\\n/g, ' ').replace(/\s+/g, ' ').trim()
          });
        }
      } catch (_) { map = null; }
      docCache.set(path, map);
    }
    if (map) for (const id of byShard.get(s)) { const d = map.get(id); if (d) out.set(id, d); }
  }));
  return out;
}

async function search(query, limit = 8) {
  if (!(await init())) return [];
  const terms = tokenize(query);
  if (!terms.length) return [];

  const hashes = [...new Set(terms.map(fnv1a))];
  const idxMaps = await Promise.all(hashes.map(fetchIdx));

  const scores = new Map();
  terms.forEach(term => {
    const map = idxMaps[hashes.indexOf(fnv1a(term))];
    if (!map) return;
    const postings = map.get(term);
    if (!postings) return;
    for (const [id, w] of postings) {
      const prev = scores.get(id);
      if (prev) { prev.score += w; prev.matched++; }
      else scores.set(id, { score: w, matched: 1 });
    }
  });
  if (!scores.size) return [];

  const ranked = [...scores.entries()]
    .map(([id, s]) => ({ id, score: s.matched > 1 ? s.score * (1 + (s.matched - 1) * 1.5) : s.score }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit * 2);

  const docs = await fetchDocs(ranked.map(r => r.id));
  const out = [], seen = new Set();
  for (const r of ranked) {
    const doc = docs.get(r.id);
    if (!doc || seen.has(doc.url)) continue;
    seen.add(doc.url);
    let score = r.score;
    const tLow = doc.title.toLowerCase(), uLow = doc.url.toLowerCase();
    for (const t of terms) {
      if (tLow.includes(t)) score += 20;
      if (uLow.includes(t)) score += 10;
    }
    out.push({ title: doc.title, url: doc.url, snippet: doc.snippet, score });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, limit);
}

window.FastxShards = {
  search,
  init,
  get meta() { return meta; },
  get ready() { return Boolean(baseUrl); }
};
})();
