/* Fastx shard engine — searches the static index hosted in the fastx-data repo
   (shravan-info/fastx-data): meta.json + domains.json + idx/*.tsv + docs/*.tsv

   Data pin: the jsDelivr URL is pinned to a commit so every file comes from the
   same build (a branch URL can serve a mix of old and new files). After a data
   rebuild, bump DATA_PIN to the new commit hash. */
(() => {
'use strict';
const DATA_PIN = '94ccfab';
const BASES = [
  'https://cdn.jsdelivr.net/gh/shravan-info/fastx-data@' + DATA_PIN + '/',
  'https://shravan-info.github.io/fastx-data/',
  'https://raw.githubusercontent.com/shravan-info/fastx-data/main/'
];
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

// NFC + keeps combining marks: Devanagari matras are \p{M}, not \p{L}.
function tokenize(q) {
  let s = q;
  try { s = q.normalize('NFC'); } catch (_) {}
  return s.toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s]/gu, ' ')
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
          totalDomains: Array.isArray(d) ? d.length : Object.keys(d).length,
          avgDocLen: m.avgDocLen || 22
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
          // 5th column is the doc token length (BM25); 4-column shards still work.
          const hasLen = cols.length >= 5;
          map.set(docId, {
            id: docId,
            url: domainUrl ? domainUrl + p : p,
            title: (cols[2] || cols[1]).trim(),
            dl: hasLen ? (+cols[cols.length - 1] || 0) : 0,
            snippet: cols.slice(3, hasLen ? -1 : undefined).join(' ').replace(/\\n/g, ' ').replace(/\s+/g, ' ').trim()
          });
        }
      } catch (_) { map = null; }
      docCache.set(path, map);
    }
    if (map) for (const id of byShard.get(s)) { const d = map.get(id); if (d) out.set(id, d); }
  }));
  return out;
}

const QUALITY_HIGH = /(^|\.)(gov|gov\.in|nic\.in|ac\.in|edu|edu\.in|gov\.uk|gov\.au|europa\.eu|un\.org|wikipedia\.org|wikisource\.org|arxiv\.org|nature\.com|nasa\.gov|isro\.gov\.in|rbi\.org\.in|python\.org|mozilla\.org|rust-lang\.org|nodejs\.org|go\.dev|w3schools\.com|khanacademy\.org|gutenberg\.org|britannica\.com|nobelprize\.org|factpedia-mr\.pages\.dev)$/;
const QUALITY_LOW = /(^|\.)(blogspot\.com|wordpress\.com|medium\.com|quora\.com|reddit\.com|fandom\.com|pinterest\.com)$/;
const qualityOf = host => QUALITY_HIGH.test(host) ? 1.25 : (QUALITY_LOW.test(host) ? 0.7 : 1.0);

async function search(query, limit = 8) {
  if (!(await init())) return [];
  const terms = tokenize(query);
  if (!terms.length) return [];

  const hashes = [...new Set(terms.map(fnv1a))];
  const idxMaps = await Promise.all(hashes.map(fetchIdx));

  // BM25 over the static shard index
  const N = meta.totalDocs || 38571;
  const avgdl = meta.avgDocLen || 22;
  const K1 = 1.2, B = 0.75;
  const hits = new Map();   // id -> { tfs: Map(term -> tf), pre }
  const idfOf = new Map();
  for (const term of terms) {
    const map = idxMaps[hashes.indexOf(fnv1a(term))];
    if (!map) continue;
    const postings = map.get(term);
    if (!postings || !postings.length) continue;
    const idf = Math.log(1 + (N - postings.length + 0.5) / (postings.length + 0.5));
    idfOf.set(term, idf);
    for (const [id, tf] of postings) {
      let d = hits.get(id);
      if (!d) { d = { tfs: new Map(), pre: 0 }; hits.set(id, d); }
      d.tfs.set(term, tf);
      d.pre += idf * (tf / (tf + K1));
    }
  }
  if (!hits.size) return [];

  const ranked = [...hits.entries()]
    .map(([id, d]) => ({ id, pre: d.pre }))
    .sort((a, b) => b.pre - a.pre)
    .slice(0, limit * 3);

  const docs = await fetchDocs(ranked.map(r => r.id));
  const out = [], seen = new Set(), hostCount = new Map();
  for (const r of ranked) {
    const doc = docs.get(r.id);
    if (!doc || seen.has(doc.url)) continue;
    const h = hits.get(r.id);
    const dl = doc.dl || avgdl;
    const tLow = doc.title.toLowerCase();
    let score = 0;
    for (const term of terms) {
      const tf = h.tfs.get(term);
      if (!tf) continue;
      const idf = idfOf.get(term) || 0;
      score += idf * (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * dl / avgdl));
      if (tLow.includes(term)) score += idf * 1.5;   // title field boost
    }
    let host = '';
    try { host = new URL(doc.url).hostname.replace(/^www\./, ''); } catch (_) {}
    score *= qualityOf(host);
    if ((hostCount.get(host) || 0) >= 2) continue;   // at most 2 results per site
    hostCount.set(host, (hostCount.get(host) || 0) + 1);
    seen.add(doc.url);
    out.push({ title: doc.title, url: doc.url, snippet: doc.snippet, score: Math.round(score * 100) / 100 });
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
